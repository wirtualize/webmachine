import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");

interface WmOptions {
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

async function wm(args: string[], options: WmOptions = {}) {
	return run(process.execPath, [cli, ...args], {
		timeout: options.timeout ?? 120_000,
		env: { ...process.env, ...options.env },
	});
}

interface CliError {
	code?: number;
	stdout?: string;
	stderr?: string;
}

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wm-trust-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function keygen(dir: string): Promise<{ directory: string; privateKey: string; publicKey: string }> {
	return JSON.parse((await wm(["image", "keygen", "--out", dir])).stdout).written;
}

async function createSidecar(dir: string, name: string, withLayer = false): Promise<string> {
	const out = join(dir, `${name}.wmi`);
	const args = ["image", "create", "--name", name, "--mem", "128", "--out", out];
	if (withLayer) {
		const distro = join(dir, `${name}.erofs`);
		await writeFile(distro, `layer-for-${name}`);
		args.push("--distro", distro);
	}
	await wm(args);
	return out;
}

/** A real packed container signed by `privateKey`. */
async function signedContainer(dir: string, name: string, privateKey: string): Promise<string> {
	const sidecar = await createSidecar(dir, name);
	const container = join(dir, `${name}.wmi.gz`);
	await wm(["image", "pack", sidecar, "--out", container]);
	await wm(["image", "sign", container, "--key", privateKey]);
	return container;
}

async function fingerprint(publicKeyFile: string): Promise<string> {
	return createHash("sha256").update(await readFile(publicKeyFile)).digest("hex");
}

test("key trust pins a named key and verify --trusted reports the match", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const container = await signedContainer(dir, "trusted", keys.privateKey);
	const keyring = join(dir, "trust");

	const trusted = JSON.parse((await wm(["key", "trust", "alice", keys.publicKey, "--keyring", keyring])).stdout);
	assert.equal(trusted.trusted.name, "alice");
	assert.equal(trusted.trusted.fingerprint, await fingerprint(keys.publicKey));
	assert.equal(trusted.keyring, resolve(keyring));

	const listed = JSON.parse((await wm(["key", "list", "--keyring", keyring])).stdout);
	assert.equal(listed.keys.length, 1);
	assert.equal(listed.keys[0].name, "alice");
	assert.equal(listed.keys[0].fingerprint, await fingerprint(keys.publicKey));

	const verified = JSON.parse((await wm(["image", "verify", container, "--trusted", "--keyring", keyring])).stdout);
	assert.equal(verified.ok, true);
	assert.equal(verified.signed, true);
	assert.equal(verified.signatureValid, true);
	assert.equal(verified.trusted.name, "alice");
	assert.equal(verified.trusted.fingerprint, await fingerprint(keys.publicKey));
	assert.equal(verified.container, true);

	// A PEM public key is accepted and fingerprints identically.
	const der = await readFile(keys.publicKey);
	const pem = createPublicKey({ key: der, format: "der", type: "spki" }).export({ type: "spki", format: "pem" });
	const pemFile = join(dir, "public.pem");
	await writeFile(pemFile, pem);
	const pemTrusted = JSON.parse((await wm(["key", "trust", "alice-pem", pemFile, "--keyring", keyring])).stdout);
	assert.equal(pemTrusted.trusted.fingerprint, await fingerprint(keys.publicKey));
	assert.equal((JSON.parse((await wm(["key", "list", "--keyring", keyring])).stdout)).keys.length, 2);

	// `--key` pinning keeps working alongside the trust store.
	const pinned = JSON.parse((await wm(["image", "verify", container, "--key", keys.publicKey])).stdout);
	assert.equal(pinned.ok, true);
	assert.equal(pinned.trusted, undefined);
});

test("an untrusted signer is distinguished from an invalid signature", async (t) => {
	const dir = await tempDir(t);
	const alice = await keygen(join(dir, "alice"));
	const bob = await keygen(join(dir, "bob"));
	const signedByBob = await signedContainer(dir, "by-bob", bob.privateKey);
	const keyring = join(dir, "trust");
	const bobFingerprint = await fingerprint(bob.publicKey);
	await wm(["key", "trust", "alice", alice.publicKey, "--keyring", keyring]);

	await assert.rejects(
		() => wm(["image", "verify", signedByBob, "--trusted", "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /signature is valid but the signer is not trusted/);
			const report = JSON.parse(error.stdout ?? "{}");
			assert.equal(report.ok, false);
			assert.equal(report.signatureValid, true);
			assert.equal(report.trusted, false);
			assert.equal(report.fingerprint, bobFingerprint);
			return true;
		},
	);

	// Same shape of image, but the signature no longer covers the manifest.
	// `verify --trusted` must report an invalid signature, not an unknown signer.
	const sidecar = await createSidecar(dir, "tampered");
	await wm(["image", "sign", sidecar, "--key", bob.privateKey]);
	const text = await readFile(sidecar, "utf8");
	const changed = text.replace('"name": "tampered"', '"name": "tamperEd"');
	assert.notEqual(changed, text);
	await writeFile(sidecar, changed);
	const tampered = join(dir, "tampered.wmi.gz");
	await wm(["image", "pack", sidecar, "--out", tampered]);

	await assert.rejects(
		() => wm(["image", "verify", tampered, "--trusted", "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /image signature: signature does not match the manifest/);
			assert.doesNotMatch(error.stderr ?? "", /not trusted/);
			const report = JSON.parse(error.stdout ?? "{}");
			assert.equal(report.signatureValid, false);
			assert.equal(report.trusted, false);
			return true;
		},
	);

	// Unsigned images are never trusted.
	const unsigned = await createSidecar(dir, "unsigned");
	await assert.rejects(
		() => wm(["image", "verify", unsigned, "--trusted", "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not signed/);
			return true;
		},
	);
});

test("untrust removes trust and keyrings are isolated per config directory", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const container = await signedContainer(dir, "isolated", keys.privateKey);
	const keyringA = join(dir, "trust-a");
	const keyringB = join(dir, "trust-b");
	const homeA = join(dir, "home-a");
	const homeB = join(dir, "home-b");
	const isolatedEnv = (home: string): NodeJS.ProcessEnv => ({ HOME: home, XDG_CONFIG_HOME: home, WM_KEYRING: "" });

	await wm(["key", "trust", "alice", keys.publicKey, "--keyring", keyringA]);
	const trustedA = JSON.parse((await wm(["image", "verify", container, "--trusted", "--keyring", keyringA])).stdout);
	assert.equal(trustedA.trusted.name, "alice");
	await assert.rejects(
		() => wm(["image", "verify", container, "--trusted", "--keyring", keyringB]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not trusted/);
			return true;
		},
	);

	// The default path follows $XDG_CONFIG_HOME, so two homes do not share trust.
	const listedA = JSON.parse((await wm(["key", "list"], { env: isolatedEnv(homeA) })).stdout);
	assert.equal(listedA.keyring, join(homeA, "webmachine", "trust"));
	assert.equal(listedA.keys.length, 0);
	await wm(["key", "trust", "alice", keys.publicKey], { env: isolatedEnv(homeA) });
	assert.equal(
		(await stat(join(homeA, "webmachine", "trust", "alice.json"))).isFile(),
		true,
	);
	const verifiedHome = JSON.parse((await wm(["image", "verify", container, "--trusted"], { env: isolatedEnv(homeA) })).stdout);
	assert.equal(verifiedHome.trusted.name, "alice");
	assert.equal((JSON.parse((await wm(["key", "list"], { env: isolatedEnv(homeB) })).stdout)).keys.length, 0);
	await assert.rejects(
		() => wm(["image", "verify", container, "--trusted"], { env: isolatedEnv(homeB) }),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not trusted/);
			return true;
		},
	);

	await wm(["key", "untrust", "alice", "--keyring", keyringA]);
	assert.equal((JSON.parse((await wm(["key", "list", "--keyring", keyringA])).stdout)).keys.length, 0);
	await assert.rejects(
		() => wm(["image", "verify", container, "--trusted", "--keyring", keyringA]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not trusted/);
			return true;
		},
	);
	await assert.rejects(
		() => wm(["key", "untrust", "alice", "--keyring", keyringA]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not trusted/);
			return true;
		},
	);
});

test("key trust rejects duplicates, malformed keys and unsafe names", async (t) => {
	const dir = await tempDir(t);
	const alice = await keygen(join(dir, "alice"));
	const bob = await keygen(join(dir, "bob"));
	const keyring = join(dir, "trust");

	await wm(["key", "trust", "alice", alice.publicKey, "--keyring", keyring]);
	await assert.rejects(
		() => wm(["key", "trust", "alice", bob.publicKey, "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /already trusted: alice \(use --force\)/);
			return true;
		},
	);

	// --force replaces the key behind an existing name; the old key loses trust.
	await wm(["key", "trust", "alice", bob.publicKey, "--keyring", keyring, "--force"]);
	const listed = JSON.parse((await wm(["key", "list", "--keyring", keyring])).stdout);
	assert.equal(listed.keys.length, 1);
	assert.equal(listed.keys[0].fingerprint, await fingerprint(bob.publicKey));

	const garbage = join(dir, "garbage.pem");
	await writeFile(garbage, "not a key");
	await assert.rejects(
		() => wm(["key", "trust", "bad", garbage, "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /public key/);
			return true;
		},
	);
	await assert.rejects(
		() => wm(["key", "trust", "bad", alice.privateKey, "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /public key/);
			return true;
		},
	);
	await assert.rejects(
		() => wm(["key", "trust", "../escape", alice.publicKey, "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /invalid trusted key name/);
			return true;
		},
	);
	assert.equal(await stat(join(dir, "escape.json")).catch(() => undefined), undefined);
});

test("--require-trusted gates unpack and boot while unsigned images still load", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const keyring = join(dir, "trust");
	await wm(["key", "trust", "release", keys.publicKey, "--keyring", keyring]);
	const container = await signedContainer(dir, "gated", keys.privateKey);

	const unpacked = JSON.parse(
		(await wm(["image", "unpack", container, "--out", join(dir, "unpacked"), "--require-trusted", "--keyring", keyring])).stdout,
	);
	assert.equal(unpacked.container, true);

	const booted = await wm(["boot", "--image", container, "--require-trusted", "--keyring", keyring, "--quiet", "--", "uname", "-m"]);
	assert.match(booted.stdout, /aarch64/);

	// A trusted sidecar boot follows the same gate.
	const sidecar = await createSidecar(dir, "sidecar");
	await wm(["image", "sign", sidecar, "--key", keys.privateKey]);
	const sidecarBoot = await wm(["boot", "--image", sidecar, "--require-trusted", "--keyring", keyring, "--quiet", "--", "uname", "-m"]);
	assert.match(sidecarBoot.stdout, /aarch64/);

	const emptyKeyring = join(dir, "empty-trust");
	await assert.rejects(
		() => wm(["image", "unpack", container, "--out", join(dir, "refused"), "--require-trusted", "--keyring", emptyKeyring]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /image trust: .*not trusted/);
			return true;
		},
	);
	assert.equal(await stat(join(dir, "refused")).catch(() => undefined), undefined);
	await assert.rejects(
		() => wm(["boot", "--image", container, "--require-trusted", "--keyring", emptyKeyring, "--quiet", "--", "true"]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /image trust: .*not trusted/);
			return true;
		},
	);

	// Unsigned images are refused only when a signature is required.
	const unsignedSidecar = await createSidecar(dir, "unsigned");
	const unsignedContainer = join(dir, "unsigned.wmi.gz");
	await wm(["image", "pack", unsignedSidecar, "--out", unsignedContainer]);
	await assert.rejects(
		() => wm(["image", "unpack", unsignedContainer, "--out", join(dir, "unsigned-out"), "--require-trusted", "--keyring", keyring]),
		(error: CliError) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr ?? "", /not signed/);
			return true;
		},
	);
	assert.equal(await stat(join(dir, "unsigned-out")).catch(() => undefined), undefined);
	await assert.rejects(
		() => wm(["boot", "--image", unsignedSidecar, "--require-trusted", "--keyring", keyring, "--quiet", "--", "true"]),
		(error: CliError) => {
			assert.equal(error.code, 2);
			assert.match(error.stderr ?? "", /not signed/);
			return true;
		},
	);
	const unsignedBoot = await wm(["boot", "--image", unsignedSidecar, "--quiet", "--", "uname", "-m"]);
	assert.match(unsignedBoot.stdout, /aarch64/);
	const unsignedInspect = JSON.parse((await wm(["image", "inspect", unsignedSidecar])).stdout);
	assert.equal(unsignedInspect.ok, true);
});
