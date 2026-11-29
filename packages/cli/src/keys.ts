/**
 * Ed25519 key handling for `wm image keygen`, `sign` and `verify`.
 *
 * Keys are DER: PKCS#8 for the private key and SPKI for the public key, the
 * same encodings WebCrypto and OpenSSL use. PEM files are accepted on input
 * for convenience; `keygen` always writes DER so the files are unambiguous.
 */
import { createPrivateKey, createPublicKey, randomBytes, type KeyObject } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { importEd25519PrivateKey } from "@wirtualize/webmachine";

export const PRIVATE_KEY_FILE = "private.pkcs8";
export const PUBLIC_KEY_FILE = "public.spki";

const PEM = /-----BEGIN [A-Z ]+-----/;

function parsePrivate(bytes: Uint8Array): KeyObject {
	const text = Buffer.from(bytes).toString("utf8");
	const key = PEM.test(text)
		? createPrivateKey({ key: text, format: "pem" })
		: createPrivateKey({ key: Buffer.from(bytes), format: "der", type: "pkcs8" });
	if (key.asymmetricKeyType !== "ed25519") {
		throw new Error(`expected an Ed25519 private key, got ${key.asymmetricKeyType ?? "an unknown key type"}`);
	}
	return key;
}

function parsePublic(bytes: Uint8Array): KeyObject {
	const text = Buffer.from(bytes).toString("utf8");
	let key: KeyObject;
	try {
		key = createPublicKey(PEM.test(text) ? { key: text, format: "pem" } : { key: Buffer.from(bytes), format: "der", type: "spki" });
	} catch (error) {
		throw new Error(`not a valid SPKI/PEM public key: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (key.asymmetricKeyType !== "ed25519") {
		throw new Error(`expected an Ed25519 public key, got ${key.asymmetricKeyType ?? "an unknown key type"}`);
	}
	return key;
}

export interface SigningKey {
	privateKey: CryptoKey;
	/** SPKI DER, embedded in the manifest as base64. */
	publicKeySpki: Uint8Array;
}

/**
 * Load a PKCS#8 (DER or PEM) private key and derive its SPKI public key.
 * Ed25519 PKCS#8 carries only the seed; Node can derive the public half.
 */
export async function loadSigningKey(path: string): Promise<SigningKey> {
	const key = parsePrivate(await readFile(path));
	const publicKeySpki = new Uint8Array(createPublicKey(key).export({ type: "spki", format: "der" }));
	const pkcs8 = new Uint8Array(key.export({ type: "pkcs8", format: "der" }));
	return { privateKey: await importEd25519PrivateKey(pkcs8), publicKeySpki };
}

/**
 * Accept SPKI DER or PEM bytes for an Ed25519 public key and return SPKI DER.
 * Anything else — an RSA/EC key, a private key, garbage — is rejected.
 */
export function normalizePublicKeyBytes(bytes: Uint8Array): Uint8Array {
	return new Uint8Array(parsePublic(bytes).export({ type: "spki", format: "der" }));
}

/** Load an SPKI (DER or PEM) public key as SPKI DER bytes. */
export async function loadPublicKey(path: string): Promise<Uint8Array> {
	return normalizePublicKeyBytes(await readFile(path));
}

export interface KeyFiles {
	directory: string;
	privateKey: string;
	publicKey: string;
}

async function writeKeyFile(path: string, data: Uint8Array, mode: number): Promise<void> {
	const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
	try {
		// "wx" creates a new file and fails on an existing path, so a planted
		// symlink at the temp name cannot redirect the write. The final rename
		// replaces the destination directory entry rather than writing through
		// an existing symlink or hardlink.
		await writeFile(temporary, data, { flag: "wx", mode });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function writeKeyPair(
	directory: string,
	pair: { privateKeyPkcs8: Uint8Array; publicKeySpki: Uint8Array },
	force: boolean,
): Promise<KeyFiles> {
	await mkdir(directory, { recursive: true });
	const privatePath = join(directory, PRIVATE_KEY_FILE);
	const publicPath = join(directory, PUBLIC_KEY_FILE);
	// Preflight both paths before writing either file. A symlinked key path is
	// refused even with --force: writing through it could overwrite arbitrary
	// files or destroy the private key with public-key bytes.
	for (const path of [privatePath, publicPath]) {
		const existing = await lstat(path).catch(() => undefined);
		if (!existing) continue;
		if (existing.isSymbolicLink()) throw new Error(`refusing to overwrite symlink: ${path}`);
		if (!existing.isFile()) throw new Error(`refusing to overwrite non-file: ${path}`);
		if (!force) throw new Error(`refusing to overwrite existing key file: ${path} (use --force)`);
	}
	await writeKeyFile(privatePath, pair.privateKeyPkcs8, 0o600);
	await writeKeyFile(publicPath, pair.publicKeySpki, 0o644);
	return { directory, privateKey: privatePath, publicKey: publicPath };
}
