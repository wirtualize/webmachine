import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");

async function wm(args: string[], timeout = 120_000) {
	return run(process.execPath, [cli, ...args], { timeout });
}

interface CliError {
	code?: number;
	stdout?: string;
	stderr?: string;
}

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wm-signature-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function keygen(dir: string): Promise<{ directory: string; privateKey: string; publicKey: string }> {
	const result = JSON.parse((await wm(["image", "keygen", "--out", dir])).stdout);
	return result.written;
}

async function createImage(dir: string, name: string, withLayer = true): Promise<string> {
	const out = join(dir, `${name}.wmi`);
	const args = ["image", "create", "--name", name, "--mem", "128", "--out", out];
	if (withLayer) {
		const distro = join(dir, "distro.bin");
		await writeFile(distro, `layer-for-${name}`);
		args.push("--distro", distro);
	}
	await wm(args);
	return out;
}

test("image keygen writes Ed25519 DER keys and refuses to clobber them", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));

	assert.equal((await readFile(join(dir, "keys", "public.spki"))).length, 44);
	assert.equal((await readFile(join(dir, "keys", "private.pkcs8"))).length, 48);
	assert.equal((await stat(keys.privateKey)).mode & 0o777, 0o600);
	assert.equal((await stat(keys.publicKey)).mode & 0o777, 0o644);

	await assert.rejects(
		() => wm(["image", "keygen", "--out", join(dir, "keys")]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /refusing to overwrite/);
			return true;
		},
	);
});

test("a signed sidecar verifies, inspects, and rejects any changed manifest byte", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const out = await createImage(dir, "sidecar");

	// Unsigned images keep working and cannot pass `verify --key`.
	const unsignedInspect = JSON.parse((await wm(["image", "inspect", out])).stdout);
	assert.equal(unsignedInspect.ok, true);
	assert.equal(unsignedInspect.signature.present, false);
	await assert.rejects(
		() => wm(["image", "verify", out, "--key", keys.publicKey]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not signed/);
			return true;
		},
	);

	await wm(["image", "sign", out, "--key", keys.privateKey]);
	const verified = JSON.parse((await wm(["image", "verify", out, "--key", keys.publicKey])).stdout);
	assert.equal(verified.ok, true);
	assert.equal(verified.signed, true);
	assert.equal(verified.alg, "Ed25519");
	const inspected = JSON.parse((await wm(["image", "inspect", out])).stdout);
	assert.equal(inspected.ok, true);
	assert.equal(inspected.signature.present, true);
	assert.equal(inspected.signature.ok, true);

	// Tamper exactly one manifest byte: "sidecar" -> "sidecaR". The manifest
	// stays schema-valid and its layer hashes still match, so only the
	// signature can catch this.
	const text = await readFile(out, "utf8");
	const tampered = text.replace('"name": "sidecar"', '"name": "sidecaR"');
	assert.notEqual(tampered, text);
	assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(text));
	await writeFile(out, tampered);

	await assert.rejects(
		() => wm(["image", "verify", out, "--key", keys.publicKey]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /image signature/);
			return true;
		},
	);
	await assert.rejects(
		() => wm(["image", "inspect", out]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /image signature/);
			const report = JSON.parse(error.stdout ?? "{}");
			assert.equal(report.ok, false);
			assert.equal(report.signature.present, true);
			assert.equal(report.signature.ok, false);
			return true;
		},
	);
});

test("signing a packed container preserves the layers and verifies", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const sidecar = await createImage(dir, "packed", false);
	const container = join(dir, "packed.wmi.gz");
	await wm(["image", "pack", sidecar, "--out", container]);
	await wm(["image", "sign", container, "--key", keys.privateKey]);

	const verified = JSON.parse((await wm(["image", "verify", container, "--key", keys.publicKey])).stdout);
	assert.equal(verified.ok, true);
	assert.equal(verified.container, true);
	const inspected = JSON.parse((await wm(["image", "inspect", container])).stdout);
	assert.equal(inspected.ok, true);
	assert.equal(inspected.signature.present, true);
	assert.equal(inspected.verification.length, 0);

	// A signed image still boots.
	const booted = await wm(["boot", "--image", container, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);
});

test("a container with a bad signature fails inspect, unpack and boot", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const sidecar = await createImage(dir, "broken");
	await wm(["image", "sign", sidecar, "--key", keys.privateKey]);

	// Make the signature stale without changing layer hashes, then pack the
	// manifest so the container carries a present-but-invalid signature.
	const text = await readFile(sidecar, "utf8");
	const tampered = text.replace('"name": "broken"', '"name": "brokeN"');
	assert.notEqual(tampered, text);
	await writeFile(sidecar, tampered);
	const container = join(dir, "broken.wmi.gz");
	await wm(["image", "pack", sidecar, "--out", container]);

	for (const args of [
		["image", "inspect", container],
		["image", "unpack", container, "--out", join(dir, "unpacked")],
		["boot", "--image", container, "--quiet", "--", "true"],
	]) {
		await assert.rejects(
			() => wm(args),
			(error: CliError) => {
				assert.match(error.stderr ?? "", /image signature/);
				return true;
			},
		);
	}
	assert.equal(await stat(join(dir, "unpacked")).catch(() => undefined), undefined);
});

test("--key generate creates a pair and signs in one step", async (t) => {
	const dir = await tempDir(t);
	const out = await createImage(dir, "generated", false);
	const keyOut = join(dir, "generated-keys");
	const result = JSON.parse((await wm(["image", "sign", out, "--key", "generate", "--key-out", keyOut])).stdout);
	assert.equal(result.keys.directory, keyOut);
	assert.equal(result.alg, "Ed25519");

	const verified = JSON.parse((await wm(["image", "verify", out, "--key", join(keyOut, "public.spki")])).stdout);
	assert.equal(verified.ok, true);
	assert.equal(verified.publicKey, result.publicKey);
});
