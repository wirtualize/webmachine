/**
 * Author trust store for signed `.wmi` images.
 *
 * A signature in `provenance.signature` only proves that the manifest and the
 * key embedded in it were produced together; an attacker who can rewrite the
 * manifest can replace both. Trust is a separate, user-owned decision: named
 * Ed25519 public keys kept in a keyring directory. `wm image verify --trusted`
 * and `--require-trusted` compare the signing key against that keyring.
 *
 * The keyring is a directory of one JSON file per name:
 *
 *   { "name": "alice", "alg": "Ed25519", "publicKey": "<base64 SPKI>",
 *     "addedAt": "2026-11-29T...Z" }
 *
 * The fingerprint is never taken from the file: it is recomputed from the
 * stored SPKI DER (SHA-256, lowercase hex), so editing an entry cannot forge
 * a fingerprint. Names are restricted to a filename-safe alphabet and are
 * never used to write outside the keyring directory.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeBase64, encodeBase64 } from "@wirtualize/webmachine";
import { normalizePublicKeyBytes } from "./keys.js";

/** Environment variable that overrides the keyring directory. */
export const KEYRING_ENV = "WM_KEYRING";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const KEYRING_NAME_RULE = '1-64 letters, digits, ".", "_" or "-", starting with a letter or digit';

/**
 * Default keyring: `$WM_KEYRING`, else `$XDG_CONFIG_HOME/webmachine/trust`,
 * else `~/.config/webmachine/trust`.
 */
export function defaultKeyringDirectory(environment: NodeJS.ProcessEnv = process.env): string {
	const configured = environment[KEYRING_ENV];
	if (configured) return configured;
	const configHome = environment.XDG_CONFIG_HOME;
	if (configHome) return join(configHome, "webmachine", "trust");
	const home = environment.HOME ?? homedir();
	return join(home, ".config", "webmachine", "trust");
}

/** Resolve an explicit `--keyring` flag value, falling back to the default. */
export function keyringDirectory(flag?: string): string {
	return flag ? flag : defaultKeyringDirectory();
}

export function assertKeyringName(name: string): string {
	if (!NAME.test(name)) throw new Error(`invalid trusted key name "${name}": use ${KEYRING_NAME_RULE}`);
	return name;
}

/**
 * Read a public key from a file path or an inline PEM document (the argument
 * itself starts with `-----BEGIN`).
 */
export async function readPublicKeyArgument(argument: string): Promise<Uint8Array> {
	const bytes = argument.includes("-----BEGIN") ? Buffer.from(argument, "utf8") : await readFile(argument);
	// Refuse a private key early: createPublicKey would throw, but this names it.
	if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(Buffer.from(bytes).toString("utf8"))) {
		throw new Error("expected a public key, got a private key");
	}
	return normalizePublicKeyBytes(bytes);
}

/** SHA-256 of the SPKI DER, lowercase hex. Stable across encodings of the same key. */
export function publicKeyFingerprint(publicKeySpki: Uint8Array): string {
	return createHash("sha256").update(publicKeySpki).digest("hex");
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	let difference = 0;
	for (let index = 0; index < a.byteLength; index++) difference |= a[index]! ^ b[index]!;
	return difference === 0;
}

export interface TrustedKey {
	name: string;
	/** SPKI DER bytes used for verification. */
	publicKeySpki: Uint8Array;
	/** Base64 SPKI, the same encoding manifests embed. */
	publicKey: string;
	fingerprint: string;
	addedAt: string;
	file: string;
}

interface StoredTrustedKey {
	name: string;
	alg: "Ed25519";
	publicKey: string;
	addedAt: string;
}

function entryPath(directory: string, name: string): string {
	return join(directory, `${assertKeyringName(name)}.json`);
}

function decodeEntry(name: string, file: string, value: unknown): TrustedKey {
	if (typeof value !== "object" || value === null) throw new Error(`malformed trust store entry: ${file}`);
	const record = value as Record<string, unknown>;
	if (record.alg !== "Ed25519") throw new Error(`unsupported key algorithm in ${file}: ${String(record.alg)}`);
	if (typeof record.publicKey !== "string") throw new Error(`missing publicKey in ${file}`);
	if (record.name !== undefined && record.name !== name) throw new Error(`trust store entry name mismatch in ${file}`);
	const decoded = decodeBase64(record.publicKey, 1024);
	// Re-parse so a corrupted or non-Ed25519 entry fails loudly instead of
	// silently never matching anything.
	let publicKeySpki: Uint8Array;
	try {
		publicKeySpki = normalizePublicKeyBytes(decoded);
	} catch (error) {
		throw new Error(`invalid Ed25519 public key in ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const addedAt = typeof record.addedAt === "string" ? record.addedAt : "";
	return {
		name,
		publicKeySpki,
		publicKey: encodeBase64(publicKeySpki),
		fingerprint: publicKeyFingerprint(publicKeySpki),
		addedAt,
		file,
	};
}

/** All trusted keys, sorted by name. A missing keyring is an empty keyring. */
export async function listTrustedKeys(directory: string): Promise<TrustedKey[]> {
	let names: string[];
	try {
		names = await readdir(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: TrustedKey[] = [];
	for (const file of names.filter((name) => name.endsWith(".json")).sort()) {
		const path = join(directory, file);
		const info = await lstat(path);
		if (!info.isFile()) throw new Error(`trust store entry is not a regular file: ${path}`);
		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(path, "utf8"));
		} catch (error) {
			throw new Error(`malformed trust store entry ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
		entries.push(decodeEntry(file.slice(0, -".json".length), path, parsed));
	}
	return entries;
}

/** Find the entry whose key equals `publicKeySpki`, or `undefined`. */
export async function findTrustedKey(directory: string, publicKeySpki: Uint8Array): Promise<TrustedKey | undefined> {
	return (await listTrustedKeys(directory)).find((entry) => equalBytes(entry.publicKeySpki, publicKeySpki));
}

function storedEntry(name: string, publicKeySpki: Uint8Array): StoredTrustedKey {
	return {
		name,
		alg: "Ed25519",
		publicKey: encodeBase64(publicKeySpki),
		addedAt: new Date().toISOString(),
	};
}

/**
 * Add `name` to the keyring. Existing names are refused unless `force`, and a
 * symlinked entry is never followed. The write is a temp file plus rename so a
 * crash cannot leave a half-written entry.
 */
export async function trustKey(directory: string, name: string, publicKeySpki: Uint8Array, force: boolean): Promise<TrustedKey> {
	assertKeyringName(name);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const target = entryPath(directory, name);
	const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (existing?.isSymbolicLink()) throw new Error(`refusing to replace symlinked trust store entry: ${target}`);
	if (existing && !force) throw new Error(`already trusted: ${name} (use --force)`);
	const temporary = join(directory, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	const stored = storedEntry(name, publicKeySpki);
	try {
		await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o644, flag: "wx" });
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	return {
		name,
		publicKeySpki,
		publicKey: stored.publicKey,
		fingerprint: publicKeyFingerprint(publicKeySpki),
		addedAt: stored.addedAt,
		file: target,
	};
}

/** Remove `name` from the keyring. A missing name is an error, not a no-op. */
export async function untrustKey(directory: string, name: string): Promise<string> {
	const target = entryPath(directory, name);
	const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!info) throw new Error(`not trusted: ${name}`);
	if (info.isDirectory()) throw new Error(`not a trust store entry: ${target}`);
	await rm(target);
	return target;
}
