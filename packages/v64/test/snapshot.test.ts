import assert from "node:assert/strict";
import test from "node:test";

import {
	checkV64SnapshotDisk,
	compareV64SnapshotArtifacts,
	compareV64SnapshotConfig,
	compareV64SnapshotIso,
	crc32,
	decodeV64Snapshot,
	encodeV64Snapshot,
	sealV64Snapshot,
	specFromV64Snapshot,
	V64_SNAPSHOT_FORMAT,
	V64_SNAPSHOT_VERSION,
	V64IntegrityError,
	V64Machine,
	V64StateError,
	V64UnsupportedError,
	validateV64Snapshot,
	type V64Snapshot,
	type V64SnapshotMachineConfig,
} from "../dist/index.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function baseConfig(): V64SnapshotMachineConfig {
	return {
		memoryMiB: 512,
		cpus: 1,
		smpJit: false,
		disableJit: false,
		acpi: false,
		machineType: "i440fx",
		qemuCompatible: false,
		cpuFeatures: null,
		firmware: "bios",
		secureBoot: false,
		tpm: false,
		network: "none",
		wispUrl: null,
		bootOrder: "cd",
		iso: {
			mode: "cached",
			url: null,
			size: null,
			sha256: null,
			verify: false,
			verifyMaxMiB: null,
			name: null,
		},
		display: { width: 1024, height: 768 },
		cmdline: "console=ttyS0,115200",
		autoLogin: true,
		waitForLogin: true,
		loginUser: "root",
		loginPrompt: "localhost login:",
		shellPrompt: "localhost:~#",
		requireIntegrity: false,
		disk: null,
		mediaDisks: [],
	};
}

function sampleSnapshot(overrides: Partial<V64Snapshot> = {}): V64Snapshot {
	const state = (overrides.state as ArrayBuffer | undefined) ?? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
	return sealV64Snapshot({
		format: V64_SNAPSHOT_FORMAT,
		version: V64_SNAPSHOT_VERSION,
		createdAt: "2026-12-31T00:00:00.000Z",
		machine: baseConfig(),
		disk: null,
		artifacts: { wasm: SHA_A, bios: SHA_B },
		iso: {
			url: "/image/alpine.iso",
			size: 69_206_016,
			sha256: null,
			name: "alpine-virt-3.24.0-x86_64.iso",
		},
		serial: { text: "localhost:~# ", shellReady: true, bytes: 14 },
		...overrides,
		stateBytes: state.byteLength,
		state,
	});
}

function persistentSnapshot(): V64Snapshot {
	const machine = baseConfig();
	machine.disk = { backend: "idb", sizeMiB: 64, name: "v64-hda" };
	const identity = JSON.stringify({ kind: "v64-idb-disk", name: "v64-hda", size: 64 * 1024 * 1024, uuid: "disk-uuid" });
	const reference = ["v86-writeback", 1, identity, "3", 64 * 1024 * 1024] as [
		string,
		number,
		string,
		string,
		number,
	];
	return sampleSnapshot({
		machine,
		disk: {
			backend: "idb",
			sizeMiB: 64,
			name: "v64-hda",
			byteLength: 64 * 1024 * 1024,
			identity,
			generation: 3,
			reference,
		},
	});
}

test("crc32 matches the standard IEEE vector", () => {
	assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("encodes and decodes a snapshot byte-for-byte", () => {
	const snapshot = persistentSnapshot();
	const bytes = encodeV64Snapshot(snapshot);
	assert.equal(new TextDecoder().decode(bytes.subarray(0, 8)), "WMV64SNP");
	const decoded = decodeV64Snapshot(bytes);
	assert.deepEqual(decoded, snapshot);
	assert.deepEqual([...new Uint8Array(decoded.state)], [1, 2, 3, 4, 5, 6, 7, 8]);

	const fromBuffer = decodeV64Snapshot(bytes.slice().buffer as ArrayBuffer);
	assert.deepEqual(fromBuffer, snapshot);
});

test("decode rejects truncated, wrong-version, bad-magic and corrupt snapshots", () => {
	const bytes = encodeV64Snapshot(sampleSnapshot());
	assert.throws(() => decodeV64Snapshot(bytes.subarray(0, 10)), /truncated/);

	const badMagic = bytes.slice();
	badMagic[0] = 0;
	assert.throws(() => decodeV64Snapshot(badMagic), /bad magic/);

	const badVersion = bytes.slice();
	badVersion[8] = 99;
	assert.throws(() => decodeV64Snapshot(badVersion), /unsupported version 99/);

	const corrupt = bytes.slice();
	corrupt[corrupt.byteLength - 1] = (corrupt[corrupt.byteLength - 1] ?? 0) ^ 1;
	assert.throws(() => decodeV64Snapshot(corrupt), /header\/state failed its CRC-32 check/);

	// The JSON header is inside the checksum, so changing a header byte is
	// rejected before it is parsed or trusted.
	const badHeader = bytes.slice();
	badHeader[17 + 2] = (badHeader[17 + 2] ?? 0) ^ 1;
	assert.throws(() => decodeV64Snapshot(badHeader), /header\/state failed its CRC-32 check/);

	const badLength = bytes.slice();
	badLength[9] = 0;
	badLength[10] = 0;
	badLength[11] = 0;
	badLength[12] = 0;
	assert.throws(() => decodeV64Snapshot(badLength), /invalid header length/);
});

test("validation rejects inconsistent metadata and disk references", () => {
	assert.throws(() => validateV64Snapshot({ ...sampleSnapshot(), format: "other" }), /unknown format/);
	assert.throws(() => validateV64Snapshot({ ...sampleSnapshot(), version: 2 }), /unsupported version 2/);
	assert.throws(() => validateV64Snapshot({ ...sampleSnapshot(), state: "nope" }), /ArrayBuffer/);
	assert.throws(() => validateV64Snapshot({ ...sampleSnapshot(), stateBytes: 99 }), /header says 99/);
	assert.throws(
		() => validateV64Snapshot({ ...sampleSnapshot(), artifacts: { wasm: "short" } }),
		/artifact wasm digest/,
	);
	const valid = sampleSnapshot();
	assert.throws(
		() => validateV64Snapshot({ ...valid, machine: { ...valid.machine, memoryMiB: 256 } }),
		/header\/state failed its CRC-32 check/,
	);

	const persistent = persistentSnapshot();
	assert.throws(
		() =>
			validateV64Snapshot({
				...persistent,
				disk: { ...persistent.disk!, reference: ["v86-writeback", 1, persistent.disk!.identity, "2", persistent.disk!.byteLength] },
			}),
		/disk reference is invalid/,
	);
	assert.throws(
		() => validateV64Snapshot({ ...persistent, disk: { ...persistent.disk!, backend: "opfs" } }),
		/does not match machine.disk/,
	);
	const memory = baseConfig();
	memory.disk = { backend: "memory", sizeMiB: 64, name: "v64-hda" };
	assert.throws(
		() =>
			validateV64Snapshot({
				...sampleSnapshot(),
				machine: memory,
				disk: {
					backend: "memory",
					sizeMiB: 64,
					name: "v64-hda",
					byteLength: 64 * 1024 * 1024,
					identity: "nope",
					generation: "0",
					reference: null,
				},
			}),
		/memory disk must not carry a write-back reference/,
	);
});

test("machine config comparison names the first difference", () => {
	const expected = baseConfig();
	assert.equal(compareV64SnapshotConfig(expected, baseConfig()), null);

	const memory = baseConfig();
	memory.memoryMiB = 256;
	assert.match(compareV64SnapshotConfig(expected, memory) ?? "", /memoryMiB is 512.*256/);

	const firmware = baseConfig();
	firmware.firmware = "uefi";
	assert.match(compareV64SnapshotConfig(expected, firmware) ?? "", /firmware is "bios".*"uefi"/);

	const iso = baseConfig();
	iso.iso = { ...iso.iso, mode: "none" };
	assert.match(compareV64SnapshotConfig(expected, iso) ?? "", /iso\.mode/);

	const disk = baseConfig();
	disk.disk = { backend: "idb", sizeMiB: 64, name: "other" };
	assert.match(compareV64SnapshotConfig(expected, disk) ?? "", /disk presence/);

	const media = baseConfig();
	media.mediaDisks = [{ name: "boot.img", bytes: 4096 }];
	assert.match(compareV64SnapshotConfig(expected, media) ?? "", /mediaDisks/);

	const display = baseConfig();
	display.display = { width: 800, height: 600 };
	assert.match(compareV64SnapshotConfig(expected, display) ?? "", /display is 1024x768.*800x600/);

	const login = baseConfig();
	login.loginPrompt = "other login:";
	assert.match(compareV64SnapshotConfig(expected, login) ?? "", /loginPrompt/);

	const autoLogin = baseConfig();
	autoLogin.autoLogin = false;
	assert.match(compareV64SnapshotConfig(expected, autoLogin) ?? "", /autoLogin/);
});

test("artifact and ISO checks refuse a different build or image", () => {
	assert.doesNotThrow(() =>
		compareV64SnapshotArtifacts({ wasm: SHA_A, bios: SHA_B }, [
			{ name: "bios", sha256: SHA_B },
			{ name: "wasm", sha256: SHA_A },
		]),
	);
	assert.throws(
		() => compareV64SnapshotArtifacts({ wasm: SHA_A }, [{ name: "wasm", sha256: SHA_B }]),
		(error: unknown) => error instanceof V64IntegrityError && /wasm has SHA-256/.test(error.message),
	);
	assert.throws(
		() => compareV64SnapshotArtifacts({ wasm: SHA_A }, []),
		/artifact wasm is missing/,
	);
	assert.throws(
		() => compareV64SnapshotArtifacts({}, [{ name: "bios", sha256: SHA_B }]),
		/prepares artifacts not in the snapshot: bios/,
	);

	const iso = { url: "/image/alpine.iso", size: 10, sha256: null, name: "alpine" };
	assert.doesNotThrow(() => compareV64SnapshotIso(iso, { ...iso, sha256Verified: false }));
	assert.throws(
		() => compareV64SnapshotIso(iso, { ...iso, size: 11, sha256Verified: false }),
		/ISO size is 11.*10/,
	);
	assert.throws(() => compareV64SnapshotIso(iso, null), /ISO attachment differs/);
});

test("persistent disk references must match identity, generation and size", () => {
	const snapshot = persistentSnapshot();
	const disk = snapshot.disk!;
	assert.doesNotThrow(() => checkV64SnapshotDisk(disk, disk.reference));
	assert.throws(
		() => checkV64SnapshotDisk(disk, ["v86-writeback", 1, JSON.stringify({ uuid: "other" }), "3", disk.byteLength]),
		/different image/,
	);
	assert.throws(
		() => checkV64SnapshotDisk(disk, [disk.reference![0], 1, disk.reference![2], "4", disk.byteLength]),
		/generation 4.*written after the snapshot/,
	);
	assert.throws(
		() => checkV64SnapshotDisk(disk, [disk.reference![0], 1, disk.reference![2], "3", disk.byteLength + 1]),
		/is .* bytes, the snapshot has/,
	);
	assert.throws(
		() => checkV64SnapshotDisk(disk, [disk.reference![0], 1, disk.reference![2], "3x", disk.byteLength]),
		/invalid generation/,
	);
	assert.throws(() => checkV64SnapshotDisk(disk, null), /missing from this machine/);
	assert.throws(() => checkV64SnapshotDisk(null, disk.reference), /persistent disk the snapshot did not/);
});

test("specFromV64Snapshot rebuilds a matching boot spec", () => {
	const snapshot = persistentSnapshot();
	const spec = specFromV64Snapshot(snapshot);
	assert.equal(spec.memoryMiB, 512);
	assert.equal(spec.cpus, 1);
	assert.equal(spec.iso, "cached");
	assert.deepEqual(spec.disk, { sizeMiB: 64, backend: "idb", name: "v64-hda" });
	// Constructing the machine validates the rebuilt spec.
	assert.doesNotThrow(() => new V64Machine(spec));

	const none = sampleSnapshot();
	none.machine.iso = { ...none.machine.iso, mode: "none" };
	assert.equal(specFromV64Snapshot(none).iso, "none");

	const media = sampleSnapshot();
	media.machine.mediaDisks = [{ name: "boot.img", bytes: 4096 }];
	assert.throws(() => specFromV64Snapshot(media), /media disks/);
});

test("restore validates the snapshot and config before booting", async () => {
	const snapshot = sampleSnapshot();
	await assert.rejects(() => V64Machine.restore({} as never), /snapshot: /);
	await assert.rejects(
		() => V64Machine.restore(snapshot, { memoryMiB: 256 }),
		/snapshot does not match this machine: memoryMiB/,
	);
	await assert.rejects(
		() => V64Machine.restore(snapshot, { cmdline: snapshot.machine.cmdline, disk: { sizeMiB: 64 } }),
		/snapshot does not match this machine: disk presence/,
	);

	const base = baseConfig();
	const media = sampleSnapshot({
		machine: { ...base, mediaDisks: [{ name: "boot.img", bytes: 4096 }] },
	});
	await assert.rejects(
		() => V64Machine.restore(media),
		(error: unknown) => error instanceof V64UnsupportedError && /media disks/.test(error.message),
	);

	const wisp = sampleSnapshot({
		machine: { ...base, network: "wisp", wispUrl: "wisp://relay.example/" },
	});
	await assert.rejects(
		() => V64Machine.restore(wisp),
		(error: unknown) => error instanceof V64UnsupportedError && /Wisp/.test(error.message),
	);

	const large = sampleSnapshot({ machine: { ...base, memoryMiB: 4096 } });
	await assert.rejects(
		() => V64Machine.restore(large),
		(error: unknown) => error instanceof V64UnsupportedError && /2048 MiB/.test(error.message),
	);

	// A valid snapshot passes validation and reaches the browser-only boot,
	// which fails with the explicit support message outside a browser.
	await assert.rejects(() => V64Machine.restore(snapshot), /v64 cannot start here/);
	await assert.rejects(
		() => V64Machine.restoreBytes(encodeV64Snapshot(snapshot)),
		/v64 cannot start here/,
	);
});

test("snapshot rejects before a machine is running", async () => {
	const machine = new V64Machine();
	await assert.rejects(
		() => machine.snapshot(),
		(error: unknown) => error instanceof V64StateError && /running machine/.test(error.message),
	);
	await assert.rejects(() => machine.snapshotBytes(), /running machine/);
});
