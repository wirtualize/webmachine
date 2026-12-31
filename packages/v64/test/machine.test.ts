import assert from "node:assert/strict";
import test from "node:test";

import { checkV64Support, V64Machine } from "../dist/index.js";

test("reports honest MVP capabilities before boot", () => {
	const machine = new V64Machine();
	assert.equal(machine.state, "created");
	assert.equal(machine.booted, false);
	assert.equal(machine.stopped, false);
	assert.equal(machine.memoryMiB, 512);
	assert.equal(machine.cpus, 1);
	assert.equal(machine.error, null);
	assert.deepEqual(machine.capabilities, {
		backend: "v64",
		guestArch: "x86_64",
		execution: "full-system-emulation",
		smp: false,
		cpus: 1,
		display: ["text-vga"],
		persistence: [],
		acpi: false,
		firmware: "bios",
		secureBoot: false,
		tpm: false,
		network: [],
		audio: false,
		snapshots: true,
		pty: false,
		exec: true,
		runtimeResize: false,
	});
	assert.throws(() => machine.write("echo nope\n"), /not running/);
});

test("accepts 1-8 CPUs and rejects invalid specs", () => {
	const two = new V64Machine({ cpus: 2 });
	assert.equal(two.cpus, 2);
	assert.equal(two.capabilities.cpus, 2);
	assert.equal(two.capabilities.smp, true);
	assert.equal(two.capabilities.acpi, true);
	assert.equal(new V64Machine({ cpus: 1 }).capabilities.smp, false);

	// Firmware is reported honestly and is never the default.
	assert.equal(new V64Machine().capabilities.firmware, "bios");
	assert.equal(new V64Machine({ firmware: "uefi", acpi: true }).capabilities.firmware, "uefi");

	assert.throws(() => new V64Machine({ cpus: 0 }), /cpus/);
	assert.throws(() => new V64Machine({ cpus: 9 }), /cpus/);
	assert.throws(() => new V64Machine({ memoryMiB: 8 }), /memoryMiB/);
	assert.throws(() => new V64Machine({ display: { width: 0, height: 768 } }), /display.width/);
	assert.throws(() => new V64Machine({ display: { width: 1024, height: -1 } }), /display.height/);
	assert.throws(() => new V64Machine({ bootTimeoutMs: 0 }), /bootTimeoutMs/);
});

test("TPM 2.0 needs ACPI and is reported honestly", () => {
	assert.throws(() => new V64Machine({ tpm: true }), /tpm requires ACPI/);
	const machine = new V64Machine({ tpm: true, acpi: true });
	assert.equal(machine.capabilities.tpm, true);
	assert.equal(machine.capabilities.acpi, true);
	assert.equal(machine.capabilities.firmware, "bios");
});

test("Secure Boot needs UEFI on q35", () => {
	assert.throws(() => new V64Machine({ secureBoot: true, acpi: true }), /secureBoot requires firmware/);
	assert.throws(
		() => new V64Machine({ secureBoot: true, firmware: "uefi", machineType: "i440fx", acpi: true }),
		/secureBoot requires machineType/,
	);
	const machine = new V64Machine({ secureBoot: true, firmware: "uefi", acpi: true });
	assert.equal(machine.capabilities.secureBoot, true);
	assert.equal(machine.capabilities.firmware, "uefi");
	assert.equal(machine.capabilities.tpm, false);
});

test("i440fx UEFI enables v64's required qemu_compatible layout", () => {
	// v64 refuses UEFI on i440fx without the flag, so the SDK must not expose
	// that broken combination as the default.
	assert.doesNotThrow(() =>
		new V64Machine({ firmware: "uefi", machineType: "i440fx", acpi: true }),
	);
	assert.throws(
		() => new V64Machine({ firmware: "uefi", machineType: "i440fx", acpi: true, qemuCompatible: false }),
		/requires qemuCompatible/,
	);
	assert.throws(
		() => new V64Machine({ machineType: "q35", acpi: true, qemuCompatible: true }),
		/qemuCompatible only applies/,
	);
});

test("cpuFeatures accepts only the v64 presets", () => {
	for (const preset of ["x86-64-v1", "x86-64-v2", "x86-64-v3"] as const) {
		assert.doesNotThrow(() => new V64Machine({ cpuFeatures: preset }));
	}
	// Omitting it is the documented default (v64's full x86_64 feature set).
	assert.doesNotThrow(() => new V64Machine());
	assert.throws(
		() => new V64Machine({ cpuFeatures: "x86-64-v4" as never }),
		/cpuFeatures must be/,
	);
});

test("disableJit is a boolean diagnostics opt-in", () => {
	// Interpreter-only execution (every instruction updates the architectural
	// RIP): used to locate a wedged guest. The default stays JIT-compiled.
	assert.doesNotThrow(() => new V64Machine({ disableJit: true }));
	assert.doesNotThrow(() => new V64Machine({ disableJit: false }));
	assert.throws(() => new V64Machine({ disableJit: "yes" as never }), /disableJit must be a boolean/);
});

test("bootOrder selects the firmware boot device, and hd needs a disk", () => {
	// The default stays CD-first (v64's 0x123) so every installer run is
	// unchanged. "hd" is for booting an installed system with driver media
	// still attached, so it must have a disk.
	assert.doesNotThrow(() => new V64Machine({ disk: { sizeMiB: 64 } }));
	assert.doesNotThrow(() => new V64Machine({ bootOrder: "cd", disk: { sizeMiB: 64 } }));
	assert.doesNotThrow(() => new V64Machine({ bootOrder: "hd", disk: { sizeMiB: 64 } }));
	assert.throws(() => new V64Machine({ bootOrder: "hd" }), /requires a disk/);
	assert.throws(
		() => new V64Machine({ bootOrder: "fd" as never, disk: { sizeMiB: 64 } }),
		/bootOrder must be/,
	);
});

test("mediaDisks validate, attach as hda/hdb and move the target disk", () => {
	const boot = new Uint8Array(4096).fill(0xaa);
	// A view into a larger buffer must hand v64 exactly the given bytes.
	const backing = new Uint8Array(8192);
	backing.set(boot, 1024);
	const view = backing.subarray(1024, 1024 + boot.byteLength);

	const mediaOnly = new V64Machine({ iso: "none", bootOrder: "hd", mediaDisks: [{ image: boot }] });
	assert.deepEqual(mediaOnly.stats().mediaDisks, [{ name: null, bytes: 4096, port: "hda" }]);
	assert.deepEqual(mediaOnly.capabilities.persistence, []);

	const two = new V64Machine({
		iso: "none",
		bootOrder: "hd",
		machineType: "q35",
		acpi: true,
		disk: { sizeMiB: 64 },
		mediaDisks: [{ image: boot, name: "boot.img" }, { image: view, name: "install.img" }],
	});
	assert.deepEqual(two.stats().mediaDisks, [
		{ name: "boot.img", bytes: 4096, port: "hda" },
		{ name: "install.img", bytes: 4096, port: "hdb" },
	]);

	// Two media disks put the target on SATA port 3, which only q35 has.
	assert.throws(
		() =>
			new V64Machine({
				disk: { sizeMiB: 64 },
				mediaDisks: [{ image: boot }, { image: boot }],
			}),
		/requires machineType: "q35"/,
	);
	assert.throws(() => new V64Machine({ mediaDisks: [{ image: new Uint8Array(0) }] }), /non-empty/);
	assert.throws(
		() => new V64Machine({ mediaDisks: [{ image: boot }, { image: boot }, { image: boot }] }),
		/at most 2/,
	);
	assert.throws(() => new V64Machine({ mediaDisks: [{} as never] }), /image is required/);
});

test("iso: none attaches no CD and reports no ISO", () => {
	const machine = new V64Machine({ iso: "none", disk: { sizeMiB: 64 }, bootOrder: "hd" });
	assert.equal(machine.state, "created");
	assert.equal(machine.iso, null);
	assert.equal(machine.stats().iso, null);
	assert.deepEqual(machine.capabilities.persistence, ["memory-disk"]);
});

test("network defaults to none and wisp requires a wisp relay URL", () => {
	// The default must stay an unplugged NIC: Windows OOBE, not the SDK,
	// decides when a guest wants the network.
	assert.deepEqual(new V64Machine().capabilities.network, []);
	assert.equal(new V64Machine().stats().network, null);

	const wisp = new V64Machine({ network: "wisp", wispUrl: "wisp://127.0.0.1:6001/" });
	assert.deepEqual(wisp.capabilities.network, ["wisp"]);
	assert.deepEqual(wisp.stats().network, {
		mode: "wisp",
		relay: "wisp://127.0.0.1:6001/",
		nic: "e1000",
		guestAddress: "192.168.86.100",
		router: "192.168.86.1",
		dns: "192.168.86.1",
		dnsMethod: "doh",
	});

	// ws/wss are the same endpoint as a WebSocket; normalize to the scheme
	// v64's adapter selects on, because a literal ws:// URL would choose its
	// unrelated raw-Ethernet relay instead.
	assert.equal(
		new V64Machine({ network: "wisp", wispUrl: "ws://relay.example:6001" }).stats().network?.relay,
		"wisp://relay.example:6001/",
	);
	assert.equal(
		new V64Machine({ network: "wisp", wispUrl: "wss://relay.example/wisp?token=1" }).stats().network?.relay,
		"wisps://relay.example/wisp?token=1",
	);

	assert.throws(() => new V64Machine({ network: "wisp" }), /requires wispUrl/);
	assert.throws(() => new V64Machine({ network: "wisp", wispUrl: "" }), /requires wispUrl/);
	assert.throws(() => new V64Machine({ network: "wisp", wispUrl: "http://relay.example/" }), /wisp:\/\/, wisps/);
	assert.throws(() => new V64Machine({ network: "wisp", wispUrl: "ftp://relay.example/" }), /wisp:\/\/, wisps/);
	assert.throws(() => new V64Machine({ network: "wisp", wispUrl: "wisp://" }), /name a relay host/);
	assert.throws(
		() => new V64Machine({ network: "wisp", wispUrl: "wisp://user:secret@relay.example/" }),
		/credentials/,
	);
	assert.throws(() => new V64Machine({ network: "wisp", wispUrl: "wisp://relay.example/#x" }), /fragment/);
	assert.throws(() => new V64Machine({ wispUrl: "wisp://relay.example/" }), /only applies to network/);
	assert.throws(() => new V64Machine({ network: "tap" as never }), /network must be/);
});

test("smpJit is opt-in and requires more than one CPU", () => {
	// v64 keeps multicore JIT off by default; the SDK must not imply it is on.
	assert.throws(() => new V64Machine({ cpus: 1, smpJit: true }), /smpJit only applies/);
	const smp = new V64Machine({ cpus: 2, smpJit: true });
	assert.equal(smp.capabilities.smp, true);
	assert.equal(smp.capabilities.cpus, 2);
});

test("exec rejects before a machine is booted", async () => {
	const machine = new V64Machine();
	await assert.rejects(() => machine.exec("uname", ["-m"]), /running machine with a ready serial shell/);
});

test("start fails with explicit reasons outside a browser", async () => {
	const machine = new V64Machine();
	await assert.rejects(() => machine.start(), /v64 cannot start here/);
	assert.equal(machine.state, "created");
});

test("stop waits for an in-flight snapshot before destroying the emulator", async () => {
	const machine = new V64Machine();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const calls: string[] = [];
	const internals = machine as unknown as Record<string, unknown>;
	internals.stateValue = "running";
	internals.snapshotInFlight = true;
	internals.snapshotDone = gate;
	internals.emulator = {
		stop: async () => {
			calls.push("stop");
		},
		destroy: async () => {
			calls.push("destroy");
		},
	};

	const stopping = machine.stop();
	await Promise.resolve();
	assert.equal(machine.state, "stopping");
	assert.deepEqual(calls, [], "stop must not touch the emulator while the snapshot is running");
	release();
	await stopping;
	assert.deepEqual(calls, ["stop", "destroy"]);
	assert.equal(machine.state, "stopped");
});

test("support detection names every missing prerequisite", () => {
	const report = checkV64Support({});
	assert.equal(report.supported, false);
	assert.ok(report.reasons.some((reason) => reason.includes("browser document")));
	assert.ok(report.reasons.some((reason) => reason.includes("WebAssembly")));
	assert.ok(report.reasons.some((reason) => reason.includes("libv86.js")));
	assert.ok(report.reasons.some((reason) => reason.includes("getRandomValues")));
});
