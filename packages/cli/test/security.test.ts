import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");
const TEMP_PREFIX = "wm-wmi-";

interface CliError {
	code?: number;
	stdout?: string;
	stderr?: string;
}

async function wm(args: string[], timeout = 120_000) {
	return run(process.execPath, [cli, ...args], { timeout });
}

async function tempDir(t: TestContext, prefix = "wm-security-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function sidecarManifest(name: string, layers: Array<Record<string, unknown>>): string {
	return JSON.stringify({
		format: "wmi/1",
		name,
		createdAt: new Date().toISOString(),
		machine: { backend: "unkernel", arch: "aarch64", memoryMiB: 128 },
		kernel: { package: "unkernel", version: "0.2.0" },
		layers,
	});
}

async function createContainer(dir: string, name: string, withLayer: boolean): Promise<string> {
	const manifest = join(dir, `${name}.wmi`);
	const args = ["image", "create", "--name", name, "--mem", "128", "--out", manifest];
	if (withLayer) {
		const layer = join(dir, "alpine.erofs");
		await writeFile(layer, "fake-erofs-layer");
		args.push("--distro", layer);
	}
	await wm(args);
	const container = join(dir, `${name}.wmi.gz`);
	await wm(["image", "pack", manifest, "--out", container]);
	return container;
}

test("remote sidecar layers are fetched and verified before boot", async (t) => {
	const dir = await tempDir(t);
	const before = new Set((await readdir(tmpdir())).filter((name) => name.startsWith(TEMP_PREFIX)));
	const layerBytes = Buffer.from("remote-sidecar-layer");
	let requests = 0;
	const server = createServer((request, response) => {
		requests++;
		if (request.url === "/redirect") {
			response.writeHead(302, { location: "file:///etc/passwd" }).end();
			return;
		}
		response.writeHead(200, { "content-length": String(layerBytes.byteLength) }).end(layerBytes);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const url = `http://127.0.0.1:${address.port}`;

	const good = join(dir, "remote.wmi");
	await writeFile(
		good,
		sidecarManifest("remote", [
			{ role: "disk", path: `${url}/layer.bin`, size: layerBytes.byteLength, sha256: sha256(layerBytes) },
		]),
	);

	// Inspect writes nothing, performs no request, and must not claim the
	// remote bytes were verified.
	const inspected = await wm(["image", "inspect", good]);
	const report = JSON.parse(inspected.stdout);
	assert.equal(report.ok, true);
	assert.equal(report.verification[0].remote, true);
	assert.equal(report.verification[0].verified, false);
	assert.equal(report.layerBytesVerified, false);
	assert.equal(requests, 0);

	// verify checks the signature only; a sidecar's layer bytes are not read.
	const keys = JSON.parse((await wm(["image", "keygen", "--out", join(dir, "keys")])).stdout).written;
	await wm(["image", "sign", good, "--key", keys.privateKey]);
	const verified = JSON.parse((await wm(["image", "verify", good, "--key", keys.publicKey])).stdout);
	assert.equal(verified.ok, true);
	assert.equal(verified.layerBytesVerified, false);

	// Matching bytes are downloaded once and the verified local copy boots.
	const booted = await wm(["boot", "--image", good, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);
	assert.ok(requests >= 1);

	const mismatched = join(dir, "bad-hash.wmi");
	await writeFile(
		mismatched,
		sidecarManifest("bad-hash", [
			{ role: "disk", path: `${url}/layer.bin`, size: layerBytes.byteLength, sha256: "0".repeat(64) },
		]),
	);
	await assert.rejects(
		() => wm(["boot", "--image", mismatched, "--quiet", "--", "true"]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /sha256 .* expected/);
			return true;
		},
	);

	const redirected = join(dir, "redirect.wmi");
	await writeFile(
		redirected,
		sidecarManifest("redirect", [
			{ role: "disk", path: `${url}/redirect`, size: layerBytes.byteLength, sha256: sha256(layerBytes) },
		]),
	);
	await assert.rejects(
		() => wm(["boot", "--image", redirected, "--quiet", "--", "true"]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /refusing redirect to "?file:/);
			return true;
		},
	);
	assert.deepEqual(
		(await readdir(tmpdir())).filter((name) => name.startsWith(TEMP_PREFIX) && !before.has(name)),
		[],
	);
});

test("image unpack --force replaces a hardlink instead of writing through it", async (t) => {
	const dir = await tempDir(t);
	const container = await createContainer(dir, "hardlink", true);
	const out = join(dir, "out");
	await mkdir(out, { recursive: true });
	const victim = join(dir, "victim");
	await writeFile(victim, "victim-content");
	await link(victim, join(out, "manifest.json"));

	await wm(["image", "unpack", container, "--out", out, "--force"]);
	assert.equal(await readFile(victim, "utf8"), "victim-content");
	assert.equal((await stat(victim)).nlink, 1);
	const extracted = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
	assert.equal(extracted.name, "hardlink");
});

test("image keygen --force refuses a symlinked output path", async (t) => {
	const dir = await tempDir(t);
	const keys = join(dir, "keys");
	await mkdir(keys, { recursive: true });
	const victim = join(dir, "victim-key");
	await writeFile(victim, "do-not-touch");
	await symlink(victim, join(keys, "public.spki"));

	await assert.rejects(
		() => wm(["image", "keygen", "--out", keys, "--force"]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /refusing to overwrite symlink/);
			return true;
		},
	);
	assert.equal(await readFile(victim, "utf8"), "do-not-touch");
	assert.equal(await lstat(join(keys, "private.pkcs8")).catch(() => undefined), undefined);
});

test("image create refuses to overwrite its distro input", async (t) => {
	const dir = await tempDir(t);
	const input = join(dir, "input.wmi");
	await writeFile(input, "original-source-bytes");
	await assert.rejects(
		() => wm(["image", "create", "--name", "self", "--distro", input, "--out", input]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /would overwrite the --distro input/);
			return true;
		},
	);
	assert.equal(await readFile(input, "utf8"), "original-source-bytes");

	// A hardlink to the input is the same inode: refuse that too.
	const hardlinked = join(dir, "hardlinked.wmi");
	await link(input, hardlinked);
	await assert.rejects(
		() => wm(["image", "create", "--name", "linked", "--distro", input, "--out", hardlinked]),
		(error: CliError) => error.code === 2,
	);
	assert.equal(await readFile(input, "utf8"), "original-source-bytes");
});

test("CLI errors never echo raw control characters from a layer path", async (t) => {
	const dir = await tempDir(t);
	const out = join(dir, "escape.wmi");
	const bytes = Buffer.from("layer");
	await writeFile(
		out,
		sidecarManifest("escape", [
			{
				role: "distro",
				path: "bad\u001b]0;pwned\u0007.erofs",
				size: bytes.byteLength,
				sha256: sha256(bytes),
			},
		]),
	);
	await assert.rejects(
		() => wm(["image", "inspect", out]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.equal((error.stderr ?? "").includes("\u001b"), false);
			assert.equal((error.stdout ?? "").includes("\u001b"), false);
			assert.match(error.stderr ?? "", /control characters/);
			return true;
		},
	);
});

test("boot --image removes its temp directory on SIGTERM", async (t) => {
	const dir = await tempDir(t);
	const container = await createContainer(dir, "signal", false);
	const before = new Set((await readdir(tmpdir())).filter((name) => name.startsWith(TEMP_PREFIX)));
	const child = spawn(process.execPath, [cli, "boot", "--image", container, "--quiet", "--", "sleep", "30"], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
	child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
	t.after(() => child.kill("SIGKILL"));

	const created = new Set<string>();
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		for (const name of await readdir(tmpdir())) {
			if (name.startsWith(TEMP_PREFIX) && !before.has(name)) created.add(name);
		}
		if (created.size > 0) break;
		await delay(25);
	}
	assert.ok(created.size > 0, `no ${TEMP_PREFIX} directory appeared (stdout=${stdout}, stderr=${stderr})`);

	child.kill("SIGTERM");
	const [code, signal] = await once(child, "exit");
	assert.ok(signal === "SIGTERM" || code === 143, `unexpected exit code ${String(code)} signal ${String(signal)}`);

	let remaining: string[] = [];
	for (let attempt = 0; attempt < 40; attempt++) {
		remaining = (await readdir(tmpdir())).filter(
			(name) => name.startsWith(TEMP_PREFIX) && (created.has(name) || !before.has(name)),
		);
		if (remaining.length === 0) break;
		await delay(25);
	}
	assert.deepEqual(remaining, []);
});

/**
 * Preload for the child CLI: deliver SIGTERM at a chosen worst moment in the
 * life of its temp directory. "create": the directory exists but the caller has
 * not seen its path. "remove": removal has been requested but not done. Either
 * way an async call stays pending long enough for the signal to be handled.
 */
const SIGNAL_HOOK = `
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const moment = process.env.WM_TEST_SIGNAL_AT;
const strike = async () => {
	process.kill(process.pid, "SIGTERM");
	await new Promise((resolve) => setTimeout(resolve, 2000));
};
const { mkdtemp, rm } = fsp;
const { mkdtempSync } = fs;
fsp.mkdtemp = async (...args) => {
	const directory = await mkdtemp(...args);
	if (moment === "create") await strike();
	return directory;
};
fs.mkdtempSync = (...args) => {
	const directory = mkdtempSync(...args);
	if (moment === "create") process.kill(process.pid, "SIGTERM");
	return directory;
};
fsp.rm = async (path, options) => {
	if (moment === "remove" && String(path).includes("wm-wmi-")) await strike();
	return rm(path, options);
};
syncBuiltinESMExports();
`;

async function bootWithSignal(dir: string, image: string, moment: "create" | "remove"): Promise<string[]> {
	const hook = join(dir, "signal-hook.mjs");
	await writeFile(hook, SIGNAL_HOOK);
	// A private TMPDIR: whatever is left in it came from this one child.
	const scratch = join(dir, `tmp-${moment}`);
	await mkdir(scratch);
	const child = spawn(
		process.execPath,
		["--import", hook, cli, "boot", "--image", image, "--quiet", "--", "true"],
		{ stdio: "ignore", env: { ...process.env, TMPDIR: scratch, WM_TEST_SIGNAL_AT: moment } },
	);
	const [code, signal] = await once(child, "exit");
	assert.ok(signal === "SIGTERM" || code === 143, `unexpected exit code ${String(code)} signal ${String(signal)}`);
	return readdir(scratch);
}

/** A sidecar manifest with one remote layer that is served by `url`. */
async function remoteManifest(dir: string, url: string): Promise<string> {
	const manifest = join(dir, "remote.wmi");
	const layer = { role: "distro", path: url, size: 4, sha256: sha256(Buffer.from("data")) };
	await writeFile(manifest, sidecarManifest("remote-signal", [layer]));
	return manifest;
}

test("SIGTERM while a container's temp directory is being created leaves nothing behind", async (t) => {
	const dir = await tempDir(t);
	const container = await createContainer(dir, "signal-create", false);
	assert.deepEqual(await bootWithSignal(dir, container, "create"), []);
});

test("SIGTERM while a remote layer's temp directory is being created leaves nothing behind", async (t) => {
	const dir = await tempDir(t);
	// Accepts the request and never answers, so the download stays pending.
	const server = createServer(() => undefined);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const manifest = await remoteManifest(dir, `http://127.0.0.1:${address.port}/layer.erofs`);
	assert.deepEqual(await bootWithSignal(dir, manifest, "create"), []);
});

test("SIGTERM while a temp directory is being removed leaves nothing behind", async (t) => {
	const dir = await tempDir(t);
	// A refused download ends the boot and goes straight to the cleanup.
	const manifest = await remoteManifest(dir, "http://127.0.0.1:9/layer.erofs");
	assert.deepEqual(await bootWithSignal(dir, manifest, "remove"), []);
	const container = await createContainer(dir, "signal-remove", false);
	const sub = join(dir, "container");
	await mkdir(sub);
	assert.deepEqual(await bootWithSignal(sub, container, "remove"), []);
});
