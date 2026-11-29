import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");

async function wm(args: string[], timeout = 120_000) {
	return run(process.execPath, [cli, ...args], { timeout });
}

test("image create writes a relocatable, hash-checked manifest", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const distro = join(dir, "alpine.erofs");
	const bytes = Buffer.from("not-a-real-image-but-a-layer");
	await writeFile(distro, bytes);
	const out = join(dir, "dev.wmi");

	const created = await wm(["image", "create", "--name", "dev", "--distro", distro, "--out", out]);
	const result = JSON.parse(created.stdout);
	assert.equal(result.written, out);
	assert.equal(result.layers[0].role, "distro");
	assert.equal(result.layers[0].path, "alpine.erofs");
	assert.equal(result.layers[0].size, bytes.length);
	assert.equal(result.layers[0].sha256, createHash("sha256").update(bytes).digest("hex"));

	const manifest = JSON.parse(await readFile(out, "utf8"));
	assert.equal(manifest.format, "wmi/1");
	assert.equal(manifest.name, "dev");
	assert.equal(manifest.machine.backend, "unkernel");
	assert.equal(manifest.machine.arch, "aarch64");
	assert.equal(manifest.layers.length, 1);

	const inspected = JSON.parse((await wm(["image", "inspect", out])).stdout);
	assert.equal(inspected.ok, true);
	assert.equal(inspected.verification[0].ok, true);
});

test("image create copies a distro from elsewhere into the image directory", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const sourceDir = join(dir, "source");
	const outputDir = join(dir, "output");
	await mkdir(sourceDir);
	await mkdir(outputDir);
	const distro = join(sourceDir, "alpine.erofs");
	await writeFile(distro, "portable-layer");
	const out = join(outputDir, "machine.wmi");

	const created = await wm(["image", "create", "--distro", distro, "--out", out]);
	const result = JSON.parse(created.stdout);
	assert.equal(result.layers[0].path, "alpine.erofs");
	assert.equal(await readFile(join(outputDir, "alpine.erofs"), "utf8"), "portable-layer");
	const inspected = JSON.parse((await wm(["image", "inspect", out])).stdout);
	assert.equal(inspected.ok, true);

	// A different source with the same basename must not overwrite the layer.
	const otherSource = join(dir, "other", "alpine.erofs");
	await mkdir(dirname(otherSource), { recursive: true });
	await writeFile(otherSource, "different-layer");
	await assert.rejects(
		() => wm(["image", "create", "--distro", otherSource, "--out", join(outputDir, "other.wmi")]),
		(error: { code?: number; stderr?: string }) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /refusing to overwrite/);
			return true;
		},
	);
});

test("image inspect rejects a tampered layer", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const distro = join(dir, "distro.bin");
	await writeFile(distro, "layer-v1");
	const out = join(dir, "machine.wmi");
	await wm(["image", "create", "--distro", distro, "--out", out]);

	await writeFile(distro, "layer-v2-tampered");
	await assert.rejects(
		() => wm(["image", "inspect", out]),
		(error: { code?: number; stdout?: string; stderr?: string }) => {
			assert.equal(error.code, 1);
			const report = JSON.parse(error.stdout ?? "{}");
			assert.equal(report.ok, false);
			assert.match(error.stderr ?? "", /size|sha256/);
			return true;
		},
	);
});

test("image inspect rejects path traversal and malformed manifests", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const out = join(dir, "bad.wmi");
	await writeFile(
		out,
		JSON.stringify({
			format: "wmi/1",
			name: "bad",
			createdAt: new Date().toISOString(),
			machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 256 },
			kernel: { package: "unkernel", version: "x" },
			layers: [{ role: "distro", path: "../escape.erofs" }],
		}),
	);
	await assert.rejects(
		() => wm(["image", "inspect", out]),
		(error: { code?: number; stderr?: string }) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /invalid \.wmi manifest/);
			assert.match(error.stderr ?? "", /\.\./);
			return true;
		},
	);
});

test("image inspect, verify and boot reject a layer without size/sha256", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const out = join(dir, "unhashed.wmi");
	await writeFile(join(dir, "alpine.erofs"), "unhashed-layer");
	await writeFile(
		out,
		JSON.stringify({
			format: "wmi/1",
			name: "unhashed",
			createdAt: new Date().toISOString(),
			machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 128 },
			kernel: { package: "unkernel", version: "x" },
			layers: [{ role: "distro", path: "alpine.erofs" }],
		}),
	);
	const keys = JSON.parse((await wm(["image", "keygen", "--out", join(dir, "keys")])).stdout).written;

	for (const args of [
		["image", "inspect", out],
		["image", "verify", out, "--key", keys.publicKey],
		["boot", "--image", out, "--quiet", "--", "true"],
	]) {
		await assert.rejects(
			() => wm(args),
			(error: { code?: number; stderr?: string }) => {
				assert.equal(error.code, 1);
				assert.match(error.stderr ?? "", /size|sha256/);
				return true;
			},
		);
	}
});

test("wm boot --image boots the recorded machine", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "wm-image-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const out = join(dir, "base.wmi");
	await wm(["image", "create", "--name", "base", "--mem", "128", "--out", out]);

	const booted = await wm(["boot", "--image", out, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);
});
