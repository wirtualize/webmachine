import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");
const TEMP_PREFIX = "wm-wmi-";

async function wm(args: string[], timeout = 120_000) {
	return run(process.execPath, [cli, ...args], { timeout });
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Independent ustar writer used to construct malformed archives. It mirrors
 * the container's deterministic fields (mode 0644, uid/gid 0, mtime 0) but
 * deliberately does not validate paths or sizes, so the reader is what is
 * under test.
 */
function rawHeader(path: string, size: number): Buffer {
	const header = Buffer.alloc(512, 0);
	header.write(path, 0, 100, "utf8");
	header.write("0000644\0", 100, "ascii");
	header.write("0000000\0", 108, "ascii");
	header.write("0000000\0", 116, "ascii");
	header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
	header.write("00000000000\0", 136, "ascii");
	header.fill(0x20, 148, 156);
	header.write("0", 156, 1, "ascii");
	header.write("ustar\0", 257, "ascii");
	header.write("00", 263, "ascii");
	header.write("0000000\0", 329, "ascii");
	header.write("0000000\0", 337, "ascii");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(checksum.toString(8).padStart(6, "0"), 148, "ascii");
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

interface RawEntry {
	path: string;
	data?: Uint8Array;
	declaredSize?: number;
}

function rawTar(entries: RawEntry[]): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const data = Buffer.from(entry.data ?? Buffer.alloc(0));
		blocks.push(rawHeader(entry.path, entry.declaredSize ?? data.byteLength), data);
		const padding = (512 - (data.byteLength % 512)) % 512;
		if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
	}
	blocks.push(Buffer.alloc(1024, 0));
	return Buffer.concat(blocks);
}

function expectFailure(
	pattern: RegExp,
	check?: (error: { code?: number; stdout?: string; stderr?: string }) => void,
) {
	return (error: { code?: number; stdout?: string; stderr?: string }) => {
		assert.equal(error.code, 1);
		assert.match(error.stderr ?? "", pattern);
		check?.(error);
		return true;
	};
}

test("pack, inspect and unpack round-trip a container with exact bytes", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const layer = join(dir, "alpine.erofs");
	const layerBytes = Buffer.from("fake-erofs-layer-bytes\n");
	await writeFile(layer, layerBytes);
	const manifest = join(dir, "machine.wmi");
	await wm(["image", "create", "--name", "portable", "--distro", layer, "--out", manifest]);
	const manifestBytes = await readFile(manifest);

	const packed = join(dir, "machine.wmi.gz");
	const packResult = JSON.parse((await wm(["image", "pack", manifest, "--out", packed])).stdout);
	assert.equal(packResult.container, true);
	assert.deepEqual(
		packResult.entries.map((entry: { path: string }) => entry.path),
		["manifest.json", "layers/alpine.erofs"],
	);

	// The same manifest and layer must produce byte-identical containers.
	const again = join(dir, "again.wmi");
	await wm(["image", "pack", manifest, "--out", again]);
	assert.deepEqual(await readFile(again), await readFile(packed));
	assert.deepEqual([...((await readFile(packed)).subarray(0, 2))], [0x1f, 0x8b]);

	const inspected = JSON.parse((await wm(["image", "inspect", packed])).stdout);
	assert.equal(inspected.container, true);
	assert.equal(inspected.ok, true);
	assert.equal(inspected.manifest.name, "portable");
	assert.equal(inspected.manifest.layers[0].path, "alpine.erofs");
	assert.equal(inspected.entries.length, 2);
	assert.equal(inspected.verification.length, 1);
	assert.equal(inspected.verification[0].ok, true);
	assert.equal(inspected.verification[0].archivePath, "layers/alpine.erofs");
	assert.equal(inspected.verification[0].sha256, sha256(layerBytes));

	const out = join(dir, "unpacked");
	await wm(["image", "unpack", packed, "--out", out]);
	assert.deepEqual(await readFile(join(out, "manifest.json")), manifestBytes);
	assert.deepEqual(await readFile(join(out, "layers", "alpine.erofs")), layerBytes);

	await assert.rejects(
		() => wm(["image", "unpack", packed, "--out", out]),
		expectFailure(/target exists: .*manifest\.json \(use --force\)/),
	);
	await wm(["image", "unpack", packed, "--out", out, "--force"]);
	assert.deepEqual(await readFile(join(out, "layers", "alpine.erofs")), layerBytes);
});

test("pack refuses a layer tampered after image create", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const layer = join(dir, "distro.bin");
	await writeFile(layer, "layer-v1");
	const manifest = join(dir, "machine.wmi");
	await wm(["image", "create", "--distro", layer, "--out", manifest]);
	await writeFile(layer, "layer-v2"); // same size, different bytes

	const out = join(dir, "tampered.wmi");
	await assert.rejects(() => wm(["image", "pack", manifest, "--out", out]), expectFailure(/sha256/));
	assert.equal(await stat(out).catch(() => undefined), undefined);
});

test("pack refuses remote and missing layers", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const base = {
		format: "wmi/1",
		name: "bad",
		createdAt: new Date().toISOString(),
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 256 },
		kernel: { package: "unkernel", version: "x" },
	};
	const remote = join(dir, "remote.wmi");
	await writeFile(
		remote,
		JSON.stringify({
			...base,
			layers: [{ role: "distro", path: "https://example.invalid/alpine.erofs", size: 1, sha256: "0".repeat(64) }],
		}),
	);
	await assert.rejects(() => wm(["image", "pack", remote, "--out", join(dir, "remote-out.wmi")]), expectFailure(/remote layers cannot be packed/));

	const missing = join(dir, "missing.wmi");
	await writeFile(
		missing,
		JSON.stringify({
			...base,
			layers: [{ role: "distro", path: "absent.erofs", size: 1, sha256: "0".repeat(64) }],
		}),
	);
	await assert.rejects(() => wm(["image", "pack", missing, "--out", join(dir, "missing-out.wmi")]), expectFailure(/missing or not a regular file/));
});

test("inspect detects a tampered layer inside a valid archive", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const layer = join(dir, "distro.bin");
	const original = Buffer.from("original-layer!!");
	await writeFile(layer, original);
	const manifest = join(dir, "machine.wmi");
	await wm(["image", "create", "--distro", layer, "--out", manifest]);
	const manifestBytes = await readFile(manifest);

	// Same length, different bytes: only the SHA-256 check can catch this.
	const tampered = Buffer.from("tampered-layer!!");
	assert.equal(tampered.byteLength, original.byteLength);
	const archive = gzipSync(
		rawTar([
			{ path: "manifest.json", data: manifestBytes },
			{ path: "layers/distro.bin", data: tampered },
		]),
		{ level: 9 },
	);
	const file = join(dir, "tampered.wmi");
	await writeFile(file, archive);

	await assert.rejects(
		() => wm(["image", "inspect", file]),
		expectFailure(/sha256 .* expected/, (error) => {
			const report = JSON.parse(error.stdout ?? "{}");
			assert.equal(report.container, true);
			assert.equal(report.ok, false);
		}),
	);
});

test("inspect rejects traversal, duplicate, truncated and oversized entries", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const traversal = join(dir, "traversal.wmi");
	await writeFile(traversal, gzipSync(rawTar([{ path: "../x", data: Buffer.from("escape") }])));
	await assert.rejects(() => wm(["image", "inspect", traversal]), expectFailure(/unsafe entry path/));

	const duplicate = join(dir, "duplicate.wmi");
	await writeFile(
		duplicate,
		gzipSync(
			rawTar([
				{ path: "layers/a", data: Buffer.from("a") },
				{ path: "layers/a", data: Buffer.from("b") },
			]),
		),
	);
	await assert.rejects(() => wm(["image", "inspect", duplicate]), expectFailure(/duplicate entry/));

	// Build a real container, then cut off its end marker and part of the data.
	const layer = join(dir, "distro.bin");
	await writeFile(layer, "truncate-me");
	const manifest = join(dir, "machine.wmi");
	await wm(["image", "create", "--distro", layer, "--out", manifest]);
	const valid = join(dir, "valid.wmi");
	await wm(["image", "pack", manifest, "--out", valid]);
	const tar = gunzipSync(await readFile(valid));
	const truncated = join(dir, "truncated.wmi");
	await writeFile(truncated, gzipSync(tar.subarray(0, tar.length - 700)));
	await assert.rejects(() => wm(["image", "inspect", truncated]), expectFailure(/truncated tar/));

	const oversized = join(dir, "oversized.wmi");
	await writeFile(
		oversized,
		gzipSync(rawTar([{ path: "manifest.json", declaredSize: 4 * 1024 ** 3 + 1 }])),
	);
	await assert.rejects(() => wm(["image", "inspect", oversized]), expectFailure(/above the .* limit/));
});

test("wm boot --image boots from a container and removes its temp dir", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const manifest = join(dir, "base.wmi");
	await wm(["image", "create", "--name", "base", "--mem", "128", "--out", manifest]);
	const container = join(dir, "base-container.wmi");
	await wm(["image", "pack", manifest, "--out", container]);

	const before = new Set((await readdir(tmpdir())).filter((name) => name.startsWith(TEMP_PREFIX)));
	const booted = await wm(["boot", "--image", container, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);
	const afterSuccess = (await readdir(tmpdir())).filter(
		(name) => name.startsWith(TEMP_PREFIX) && !before.has(name),
	);
	assert.deepEqual(afterSuccess, []);

	await assert.rejects(
		() => wm(["boot", "--image", container, "--quiet", "--", "sh", "-c", "exit 3"]),
		(error: { code?: number }) => error.code === 3,
	);
	const afterFailure = (await readdir(tmpdir())).filter(
		(name) => name.startsWith(TEMP_PREFIX) && !before.has(name),
	);
	assert.deepEqual(afterFailure, []);
});

test("plain JSON .wmi inspect and boot still work", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-container-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const manifest = join(dir, "plain.wmi");
	await wm(["image", "create", "--name", "plain", "--mem", "128", "--out", manifest]);

	const inspected = JSON.parse((await wm(["image", "inspect", manifest])).stdout);
	assert.equal(inspected.container, false);
	assert.equal(inspected.ok, true);
	assert.equal(inspected.manifest.name, "plain");

	const booted = await wm(["boot", "--image", manifest, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);
});
