/** `wm key export` / `wm key import` (ADR-0017), against the built CLI. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");

interface CliError {
	code?: number;
	stdout?: string;
	stderr?: string;
}

async function wm(...args: string[]) {
	return run(process.execPath, [cli, ...args], { timeout: 120_000 });
}

/** Run a command expected to exit with `code`; return what it printed. */
async function fails(code: number, args: string[]): Promise<{ stdout: string; stderr: string }> {
	try {
		await wm(...args);
	} catch (error) {
		const failure = error as CliError;
		assert.equal(failure.code, code, `${args.join(" ")}: ${failure.stderr}`);
		return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
	}
	assert.fail(`${args.join(" ")} exited 0, expected ${code}`);
}

async function tempDir(t: TestContext): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "wm-bundle-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

interface Keys {
	privateKey: string;
	publicKey: string;
	fingerprint: string;
}

async function keygen(dir: string): Promise<Keys> {
	const written = JSON.parse((await wm("image", "keygen", "--out", dir)).stdout).written;
	return { ...written, fingerprint: createHash("sha256").update(await readFile(written.publicKey)).digest("hex") };
}

async function signedImage(dir: string, name: string, privateKey: string): Promise<string> {
	const sidecar = join(dir, `${name}.wmi`);
	const container = join(dir, `${name}.wmi.gz`);
	await wm("image", "create", "--name", name, "--mem", "128", "--out", sidecar);
	await wm("image", "pack", sidecar, "--out", container);
	await wm("image", "sign", container, "--key", privateKey);
	return container;
}

/** Every keyring file and its bytes, to show that nothing changed. */
async function contents(keyring: string): Promise<Record<string, string>> {
	const names = await readdir(keyring).catch(() => [] as string[]);
	return Object.fromEntries(await Promise.all(names.sort().map(async (name) => [name, await readFile(join(keyring, name), "utf8")])));
}

const changes = (stdout: string): string[] =>
	JSON.parse(stdout).changes.map((item: { action: string; status: string }) => `${item.action}:${item.status}`);

test("key export writes a private, canonical bundle of public keys", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const keyring = join(dir, "trust");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", keyring);
	const out = join(dir, "bundle.json");

	const report = JSON.parse((await wm("key", "export", "--keyring", keyring, "--out", out)).stdout);
	assert.equal(report.entries, 1);
	const bytes = await readFile(out);
	assert.equal(report.sha256, createHash("sha256").update(bytes).digest("hex"));
	assert.equal((await stat(out)).mode & 0o777, 0o600);
	const bundle = JSON.parse(bytes.toString("utf8"));
	assert.equal(bundle.format, "wm-trust-bundle");
	assert.equal(bundle.version, 1);
	assert.equal(bundle.entries[0].publicKey, (await readFile(keys.publicKey)).toString("base64"));
	assert.doesNotMatch(bytes.toString("utf8"), /PRIVATE|MC4CAQ/);

	assert.equal((await wm("key", "export", "--keyring", keyring)).stdout, bytes.toString("utf8"));
	assert.match((await fails(1, ["key", "export", "--keyring", keyring, "--out", out])).stderr, /target exists/);
	await wm("key", "export", "--keyring", keyring, "--out", out, "--force");
	assert.match(
		(await fails(1, ["key", "export", "--keyring", keyring, "--out", join(keyring, "x.json")])).stderr,
		/keyring directory/,
	);
	await fails(2, ["key", "export", "--keyring", keyring, "--outt", out]);
});

test("a revocation travels, the dry run changes nothing and a second import is a no-op", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const image = await signedImage(dir, "shipped", keys.privateKey);
	const here = join(dir, "here");
	const there = join(dir, "there");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", here);
	await wm("key", "trust", "bob-knows-alice", keys.publicKey, "--keyring", there);
	await wm("key", "revoke", "alice", "--reason", "laptop lost", "--keyring", here);
	await wm("key", "export", "--keyring", here, "--out", bundle);
	await wm("image", "verify", image, "--trusted", "--keyring", there);
	const entry = join(there, "bob-knows-alice.json");
	await chmod(entry, 0o600);

	const before = await contents(there);
	const dry = JSON.parse((await wm("key", "import", bundle, "--dry-run", "--keyring", there)).stdout);
	assert.equal(dry.dryRun, true);
	assert.equal(dry.applied, 0);
	assert.equal(dry.pending, 0);
	assert.equal(dry.changes.length, 1);
	assert.equal(dry.changes[0].action, "revoke");
	assert.equal(dry.changes[0].name, "bob-knows-alice");
	assert.equal(dry.changes[0].revokedReason, "laptop lost");
	assert.match(dry.bundle.sha256, /^[0-9a-f]{64}$/);
	assert.deepEqual(await contents(there), before);

	const applied = JSON.parse((await wm("key", "import", bundle, "--keyring", there)).stdout);
	assert.equal(applied.applied, 1);
	assert.deepEqual(applied.changes, dry.changes);
	// A rewritten entry is no more readable than the operator left it.
	assert.equal((await stat(entry)).mode & 0o777, 0o600);
	assert.match((await fails(1, ["image", "verify", image, "--trusted", "--keyring", there])).stderr, /revoked at .*laptop lost/);
	await fails(2, ["boot", "--image", image, "--require-trusted", "--keyring", there, "--quiet", "--", "true"]);

	const after = await contents(there);
	const again = JSON.parse((await wm("key", "import", bundle, "--keyring", there)).stdout);
	assert.deepEqual(again.changes, []);
	assert.deepEqual(await contents(there), after);
});

test("untrust leaves an exportable revocation, and a re-pin clears it", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const image = await signedImage(dir, "shipped", keys.privateKey);
	const source = join(dir, "source");
	const target = join(dir, "target");
	const bundle = join(dir, "bundle.json");
	const liveBundle = join(dir, "live.json");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", source);

	// Untrust still means untrusted locally: absent from list, reason untrusted.
	await wm("key", "untrust", "alice", "--keyring", source);
	assert.equal(JSON.parse((await wm("key", "list", "--keyring", source)).stdout).keys.length, 0);
	const locally = await fails(1, ["image", "verify", image, "--trusted", "--keyring", source]);
	assert.equal(JSON.parse(locally.stdout).reason, "untrusted");
	await fails(1, ["key", "untrust", "alice", "--keyring", source]);

	// The removal is exported as a revocation tombstone.
	await wm("key", "export", "--keyring", source, "--out", bundle);
	const exported = JSON.parse(await readFile(bundle, "utf8"));
	assert.equal(exported.entries.length, 1);
	assert.equal(exported.entries[0].name, "alice");
	assert.match(exported.entries[0].revokedAt, /^\d{4}-\d{2}-\d{2}T/);

	await wm("key", "trust", "bob-knows-alice", keys.publicKey, "--keyring", target);
	await wm("key", "import", bundle, "--keyring", target);
	assert.match((await fails(1, ["image", "verify", image, "--trusted", "--keyring", target])).stderr, /revoked at/);

	// Re-pinning the same key locally wins over the stale removal tombstone.
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", source);
	await wm("key", "export", "--keyring", source, "--out", liveBundle);
	const live = JSON.parse(await readFile(liveBundle, "utf8"));
	assert.equal(live.entries.length, 1);
	assert.equal(live.entries[0].revokedAt, undefined);
	const verified = JSON.parse((await wm("image", "verify", image, "--trusted", "--keyring", source)).stdout);
	assert.equal(verified.trusted.name, "alice");

	// Import stays monotonic: the live bundle cannot undo the revocation.
	await wm("key", "import", liveBundle, "--keyring", target);
	assert.match((await fails(1, ["image", "verify", image, "--trusted", "--keyring", target])).stderr, /revoked at/);
});

test("reusing a removed key's name keeps the old key's removal in exports", async (t) => {
	const dir = await tempDir(t);
	const oldKey = await keygen(join(dir, "old"));
	const newKey = await keygen(join(dir, "new"));
	const source = join(dir, "source");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "shared", oldKey.publicKey, "--keyring", source);
	await wm("key", "untrust", "shared", "--keyring", source);
	await wm("key", "trust", "shared", newKey.publicKey, "--keyring", source);
	const listed = JSON.parse((await wm("key", "list", "--keyring", source)).stdout).keys;
	assert.deepEqual(listed.map((key: { name: string }) => key.name), ["shared"]);

	await wm("key", "export", "--keyring", source, "--out", bundle);
	const entries = JSON.parse(await readFile(bundle, "utf8")).entries as Array<{ name: string; revokedAt?: string; publicKey: string }>;
	assert.equal(entries.length, 2);
	const oldBase64 = Buffer.from(await readFile(oldKey.publicKey)).toString("base64");
	const newBase64 = Buffer.from(await readFile(newKey.publicKey)).toString("base64");
	const oldEntry = entries.find((entry) => entry.publicKey === oldBase64);
	const newEntry = entries.find((entry) => entry.publicKey === newBase64);
	assert.ok(oldEntry);
	assert.ok(newEntry);
	assert.notEqual(oldEntry.name, "shared");
	assert.match(oldEntry.name, /^shared\.removed-[0-9a-f]{8}$/);
	assert.match(oldEntry.revokedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
	assert.equal(newEntry.name, "shared");
	assert.equal(newEntry.revokedAt, undefined);

	// A hostile bundle cannot drop the hidden removal by claiming its name.
	const target = join(dir, "target");
	const attacker = join(dir, "attacker");
	const hostile = join(dir, "hostile.json");
	await wm("key", "trust", "shared", oldKey.publicKey, "--keyring", target);
	await wm("key", "untrust", "shared", "--keyring", target);
	await wm("key", "trust", "shared", newKey.publicKey, "--keyring", attacker);
	await wm("key", "revoke", "shared", "--keyring", attacker);
	await wm("key", "export", "--keyring", attacker, "--out", hostile);
	await wm("key", "import", hostile, "--keyring", target);
	const after = JSON.parse((await wm("key", "export", "--keyring", target)).stdout).entries as Array<{ name: string; revokedAt?: string; publicKey: string }>;
	assert.equal(after.length, 2);
	const keptOld = after.find((entry) => entry.publicKey === oldBase64);
	const keptNew = after.find((entry) => entry.publicKey === newBase64);
	assert.ok(keptOld?.revokedAt);
	assert.match(keptOld.name, /^shared\.removed-[0-9a-f]{8}$/);
	assert.ok(keptNew?.revokedAt);
});

test("revoke then untrust keeps the revocation reason for export", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const keyring = join(dir, "trust");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", keyring);
	await wm("key", "revoke", "alice", "--reason", "laptop lost", "--keyring", keyring);
	await wm("key", "untrust", "alice", "--keyring", keyring);
	await wm("key", "export", "--keyring", keyring, "--out", bundle);
	const exported = JSON.parse(await readFile(bundle, "utf8"));
	assert.equal(exported.entries[0].revokedReason, "laptop lost");
});

test("a new key needs its fingerprint, and then boot --require-trusted accepts its image", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const image = await signedImage(dir, "shipped", keys.privateKey);
	const source = join(dir, "source");
	const target = join(dir, "target");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", source);
	await wm("key", "export", "--keyring", source, "--out", bundle);

	for (const extra of [["--dry-run"], []]) {
		const pending = await fails(3, ["key", "import", bundle, "--keyring", target, ...extra]);
		assert.deepEqual(changes(pending.stdout), ["add:needs-approval"]);
		assert.match(pending.stderr, new RegExp(`--trust ${keys.fingerprint}`));
		assert.deepEqual(await contents(target), {});
	}
	await fails(1, ["image", "verify", image, "--trusted", "--keyring", target]);
	// The bundle picks the names, so a name is not an approval.
	assert.match((await fails(2, ["key", "import", bundle, "--keyring", target, "--trust", "alice"])).stderr, /not a key fingerprint/);
	await fails(2, ["key", "import", bundle, "--keyring", target, "--trust", "0".repeat(64)]);

	const done = JSON.parse(
		(await wm("key", "import", bundle, "--keyring", target, "--trust", keys.fingerprint.slice(0, 16))).stdout,
	);
	assert.equal(done.applied, 1);
	assert.equal(done.pending, 0);
	const booted = await wm("boot", "--image", image, "--require-trusted", "--keyring", target, "--quiet", "--", "uname", "-m");
	assert.match(booted.stdout, /aarch64/);
});

test("later expiries and name conflicts wait, and nothing is overwritten", async (t) => {
	const dir = await tempDir(t);
	const mine = await keygen(join(dir, "mine"));
	const theirs = await keygen(join(dir, "theirs"));
	const source = join(dir, "source");
	const target = join(dir, "target");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "release", theirs.publicKey, "--keyring", source);
	await wm("key", "trust", "carol", mine.publicKey, "--keyring", source, "--expires", "2030-01-01T00:00:00Z");
	await wm("key", "export", "--keyring", source, "--out", bundle);
	// Locally "Release" is a different key, and carol's key expires sooner.
	await wm("key", "trust", "Release", mine.publicKey, "--keyring", target, "--expires", "2027-01-01T00:00:00Z");
	const before = await contents(target);

	const pending = await fails(3, ["key", "import", bundle, "--keyring", target, "--trust", theirs.fingerprint]);
	assert.deepEqual(changes(pending.stdout), ["extend-expiry:needs-approval", "add:needs-name"]);
	assert.deepEqual(await contents(target), before);

	await wm(
		"key", "import", bundle, "--keyring", target,
		"--trust", theirs.fingerprint,
		"--rename", `${theirs.fingerprint}=release-theirs`,
		"--extend", mine.fingerprint,
	);
	const listed = JSON.parse((await wm("key", "list", "--keyring", target)).stdout).keys;
	assert.deepEqual(
		listed.map((key: { name: string; fingerprint: string; expiresAt?: string }) => [key.name, key.fingerprint, key.expiresAt]),
		[
			["Release", mine.fingerprint, "2030-01-01T00:00:00.000Z"],
			["release-theirs", theirs.fingerprint, undefined],
		],
	);
});

test("a rotation chain survives the trip when the old key is trusted at the other end", async (t) => {
	const dir = await tempDir(t);
	const old = await keygen(join(dir, "old"));
	const next = await keygen(join(dir, "next"));
	const source = join(dir, "source");
	const target = join(dir, "target");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "release-1", old.publicKey, "--keyring", source);
	await wm("key", "trust", "release-1", old.publicKey, "--keyring", target);
	await wm(
		"key", "rotate", "release-1", "release-2", next.publicKey,
		"--old-private-key", old.privateKey, "--revoke-old", "--keyring", source,
	);
	await wm("key", "export", "--keyring", source, "--out", bundle);

	const report = JSON.parse((await wm("key", "import", bundle, "--keyring", target, "--trust", next.fingerprint)).stdout);
	assert.equal(report.changes.find((item: { action: string }) => item.action === "add").rotation, "verified");
	const listed = JSON.parse((await wm("key", "list", "--keyring", target)).stdout).keys;
	assert.equal(listed[0].status, "revoked");
	assert.equal(listed[0].rotatedTo, next.fingerprint);
	assert.equal(listed[1].rotation.verified, true);
	await contents(source).then(async (was) => {
		await wm("key", "import", bundle, "--keyring", source);
		assert.deepEqual(await contents(source), was, "importing a keyring's own export changes nothing");
	});
});

test("a refused bundle or a mistyped option leaves the keyring alone", async (t) => {
	const dir = await tempDir(t);
	const keys = await keygen(join(dir, "keys"));
	const source = join(dir, "source");
	const target = join(dir, "target");
	const bundle = join(dir, "bundle.json");
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", source);
	await wm("key", "revoke", "alice", "--keyring", source);
	await wm("key", "export", "--keyring", source, "--out", bundle);
	await wm("key", "trust", "alice", keys.publicKey, "--keyring", target);
	const before = await contents(target);
	const text = await readFile(bundle, "utf8");

	const bad = join(dir, "bad.json");
	const refused: Array<[string | Buffer, RegExp]> = [
		[text.replace('"version": 1', '"version": 2'), /unsupported version 2/],
		[text.replace('"name": "alice"', '"name": "alice",\n      "extra": true'), /unknown field/],
		[`${text}${" ".repeat(1024 * 1024)}`, /larger than 1048576 bytes/],
		[await readFile(keys.privateKey), /invalid trust bundle/],
		[`-----BEGIN PRIVATE KEY-----\n`, /private key material/],
	];
	for (const [data, expected] of refused) {
		await writeFile(bad, data);
		assert.match((await fails(1, ["key", "import", bad, "--keyring", target])).stderr, expected);
	}
	assert.match((await fails(1, ["key", "import", dir, "--keyring", target])).stderr, /not a regular file/);
	// What the error quotes from the file must not drive the terminal.
	await writeFile(bad, text.replace('"version": 1', '"version": "\\u001b]0;x\\u009b"'));
	const hostile = (await fails(1, ["key", "import", bad, "--keyring", target])).stderr;
	assert.match(hostile, /unsupported version \\x1b\]0;x\\x9b/);
	assert.doesNotMatch(hostile, /[\u001b\u009b]/);
	for (const args of [
		["--dryrun"],
		["--dry-run=false"],
		["--trust"],
		["--rename", "nonsense"],
		["extra-argument"],
	]) {
		await fails(2, ["key", "import", bundle, "--keyring", target, ...args]);
	}
	// `--dry-run <file>` would swallow the file name; it must not import.
	await fails(2, ["key", "import", "--dry-run", bundle, "--keyring", target]);
	assert.deepEqual(await contents(target), before);
});
