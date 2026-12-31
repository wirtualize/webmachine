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
 *   { "format": "wm-trust/1", "name": "alice", "alg": "Ed25519",
 *     "publicKey": "<base64 SPKI>", "addedAt": "2026-11-29T...Z",
 *     "expiresAt": "2027-11-29T...Z"?,                 // optional expiry
 *     "revokedAt": "2026-12-01T...Z"?,                 // optional revocation
 *     "revokedReason": "key compromise"?,              //   tombstone fields
 *     "removedAt": "2026-12-02T...Z"?,                 // hidden untrust tombstone
 *     "rotatedTo": "<fingerprint>"?,                   // set on the old key
 *     "rotation": { "fromName", "fromFingerprint",     // set on the new key:
 *                   "signedAt", "signature" }? }       //  old key signed it
 *
 * The fingerprint is never taken from the file: it is recomputed from the
 * stored SPKI DER (SHA-256, lowercase hex), so editing an entry cannot forge
 * a fingerprint. Names are restricted to a filename-safe alphabet and are
 * never used to write outside the keyring directory.
 *
 * Trust metadata is evaluated at verification time (see `keyStatus`): a
 * revoked or expired key no longer satisfies `--trusted` /
 * `--require-trusted`, and is reported with a distinct reason. `WM_NOW`
 * (an ISO timestamp) overrides the clock for tests.
 *
 * `wm key untrust` keeps the entry as a hidden removal tombstone (`removedAt`):
 * it is ignored locally (the key is untrusted and absent from `wm key list`)
 * but exported as a revocation so other machines stop trusting it.
 *
 * Records move to and from the browser store as a trust bundle; the format and
 * merge rules live in the SDK (`trust-bundle.ts`, ADR-0017).
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	decodeBase64,
	displacedRemovalName,
	encodeBase64,
	rotationPayloadBytes,
	verifyTrustRotation,
	type TrustImportWrite,
	type TrustRecord,
	type TrustRotationRecord,
} from "@wirtualize/webmachine";
import { normalizePublicKeyBytes } from "./keys.js";

/** Environment variable that overrides the keyring directory. */
export const KEYRING_ENV = "WM_KEYRING";

/** Environment variable that overrides the wall clock (ISO timestamp), for tests. */
export const TRUST_NOW_ENV = "WM_NOW";

/** On-disk format marker written into new entries and accepted when absent. */
export const KEYRING_FORMAT = "wm-trust/1";

export { ROTATION_FORMAT, rotationPayloadBytes } from "@wirtualize/webmachine";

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

export type KeyRotation = TrustRotationRecord;

export interface TrustedKey {
	name: string;
	/** SPKI DER bytes used for verification. */
	publicKeySpki: Uint8Array;
	/** Base64 SPKI, the same encoding manifests embed. */
	publicKey: string;
	fingerprint: string;
	addedAt: string;
	/** ISO instant after which the key no longer satisfies trust. */
	expiresAt?: string;
	/** ISO instant the key was revoked. A revoked key never satisfies trust. */
	revokedAt?: string;
	/** Operator-supplied reason recorded with the revocation. */
	revokedReason?: string;
	/** ISO instant the key was removed with untrust (hidden locally, exported as revoked). */
	removedAt?: string;
	/** Fingerprint of the replacement key, set on the rotated-away key. */
	rotatedTo?: string;
	/** Rotation record: the old key's signature over this key's fingerprint. */
	rotation?: KeyRotation;
	file: string;
}

interface StoredTrustedKey {
	format?: typeof KEYRING_FORMAT;
	name: string;
	alg: "Ed25519";
	publicKey: string;
	addedAt: string;
	expiresAt?: string;
	revokedAt?: string;
	revokedReason?: string;
	removedAt?: string;
	rotatedTo?: string;
	rotation?: KeyRotation;
}

function entryPath(directory: string, name: string): string {
	return join(directory, `${assertKeyringName(name)}.json`);
}

const FINGERPRINT = /^[0-9a-f]{64}$/;

/** Parse an optional ISO timestamp field, normalizing it when present. */
function optionalTimestamp(record: Record<string, unknown>, field: string, file: string): string | undefined {
	const value = record[field];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
		throw new Error(`trusted key "${record.name ?? file}" has an invalid ${field}`);
	}
	return new Date(value).toISOString();
}

/** Parse and validate an optional key-rotation record. */
function optionalRotation(record: Record<string, unknown>, file: string): KeyRotation | undefined {
	const value = record.rotation;
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || value === null) throw new Error(`malformed rotation record in ${file}`);
	const rotation = value as Record<string, unknown>;
	if (typeof rotation.fromName !== "string" || !NAME.test(rotation.fromName)) {
		throw new Error(`rotation record in ${file} has an invalid fromName`);
	}
	if (typeof rotation.fromFingerprint !== "string" || !FINGERPRINT.test(rotation.fromFingerprint)) {
		throw new Error(`rotation record in ${file} has an invalid fromFingerprint`);
	}
	if (typeof rotation.signedAt !== "string" || Number.isNaN(Date.parse(rotation.signedAt))) {
		throw new Error(`rotation record in ${file} has an invalid signedAt`);
	}
	if (typeof rotation.signature !== "string") throw new Error(`rotation record in ${file} has no signature`);
	return {
		fromName: rotation.fromName,
		fromFingerprint: rotation.fromFingerprint,
		signedAt: new Date(rotation.signedAt).toISOString(),
		signature: rotation.signature,
	};
}

function decodeEntry(name: string, file: string, value: unknown): TrustedKey {
	if (typeof value !== "object" || value === null) throw new Error(`malformed trust store entry: ${file}`);
	const record = value as Record<string, unknown>;
	if (record.format !== undefined && record.format !== KEYRING_FORMAT) {
		throw new Error(`unsupported trust store format in ${file}: ${String(record.format)}`);
	}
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
	if (record.rotatedTo !== undefined && (typeof record.rotatedTo !== "string" || !FINGERPRINT.test(record.rotatedTo))) {
		throw new Error(`trusted key "${name}" has an invalid rotatedTo`);
	}
	const expiresAt = optionalTimestamp(record, "expiresAt", file);
	const revokedAt = optionalTimestamp(record, "revokedAt", file);
	const removedAt = optionalTimestamp(record, "removedAt", file);
	const rotation = optionalRotation(record, file);
	return {
		name,
		addedAt,
		...(expiresAt ? { expiresAt } : {}),
		...(revokedAt ? { revokedAt } : {}),
		...(typeof record.revokedReason === "string" ? { revokedReason: record.revokedReason } : {}),
		...(removedAt ? { removedAt } : {}),
		...(record.rotatedTo !== undefined ? { rotatedTo: record.rotatedTo as string } : {}),
		...(rotation ? { rotation } : {}),
		publicKeySpki,
		publicKey: encodeBase64(publicKeySpki),
		fingerprint: publicKeyFingerprint(publicKeySpki),
		file,
	};
}

/**
 * Trusted keys, sorted by name. A missing keyring is an empty keyring. Hidden
 * removal tombstones are skipped unless `includeRemoved` is set (export only).
 */
export async function listTrustedKeys(directory: string, options: { includeRemoved?: boolean } = {}): Promise<TrustedKey[]> {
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
		const entry = decodeEntry(file.slice(0, -".json".length), path, parsed);
		if (entry.removedAt !== undefined && !options.includeRemoved) continue;
		entries.push(entry);
	}
	return entries;
}

/** Find the entry whose key equals `publicKeySpki`, or `undefined`. */
export async function findTrustedKey(directory: string, publicKeySpki: Uint8Array): Promise<TrustedKey | undefined> {
	return (await listTrustedKeys(directory)).find((entry) => equalBytes(entry.publicKeySpki, publicKeySpki));
}

/**
 * Find the entry for `publicKeySpki` and evaluate it. Several names may pin
 * the same key (for example after a rename); any entry that currently
 * satisfies trust wins, otherwise the first matching entry's failure is
 * reported (so a revoked pin cannot be hidden by a stale expired one or vice
 * versa, and a live pin is not defeated by a leftover tombstone).
 */
export async function findTrustedKeyStatus(
	directory: string,
	publicKeySpki: Uint8Array,
	nowMs: number = nowMilliseconds(),
): Promise<{ entry: TrustedKey; status: TrustedKeyStatus } | undefined> {
	const matches = (await listTrustedKeys(directory)).filter((entry) => equalBytes(entry.publicKeySpki, publicKeySpki));
	if (matches.length === 0) return undefined;
	for (const entry of matches) {
		const status = keyStatus(entry, nowMs);
		if (status.state === "trusted") return { entry, status };
	}
	const entry = matches[0]!;
	return { entry, status: keyStatus(entry, nowMs) };
}

function storedEntry(name: string, publicKeySpki: Uint8Array, options: KeyTrustOptions = {}): StoredTrustedKey {
	return {
		format: KEYRING_FORMAT,
		name,
		alg: "Ed25519",
		publicKey: encodeBase64(publicKeySpki),
		addedAt: new Date().toISOString(),
		...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
	};
}

export interface KeyTrustOptions {
	/** Normalized ISO expiry stored with the entry. */
	expiresAt?: string;
}

/**
 * Validate and normalize an `--expires` value: it must be an ISO timestamp.
 * A past value is accepted (the key simply does not satisfy trust).
 */
export function normalizeExpiresAt(value: string | undefined): string | undefined {
	if (value === undefined || value === "") return undefined;
	if (Number.isNaN(Date.parse(value))) {
		throw new Error(`invalid --expires value "${value}": use an ISO timestamp such as 2027-12-31T00:00:00Z`);
	}
	return new Date(value).toISOString();
}

/** The verification clock: `$WM_NOW` (ISO) when set, otherwise the wall clock. */
export function nowMilliseconds(environment: NodeJS.ProcessEnv = process.env): number {
	const override = environment[TRUST_NOW_ENV];
	if (override) {
		const parsed = Date.parse(override);
		if (Number.isNaN(parsed)) {
			throw new Error(`invalid ${TRUST_NOW_ENV} value "${override}": use an ISO timestamp`);
		}
		return parsed;
	}
	return Date.now();
}

export type TrustState = "trusted" | "expired" | "revoked";

export interface TrustedKeyStatus {
	state: TrustState;
	/** Human-readable why the key does not satisfy trust. */
	reason?: string;
}

/**
 * Evaluate an entry against the clock. Revocation wins over expiry: a revoked
 * key is revoked regardless of any expiry. Revocation never lapses locally;
 * `wm key untrust` hides the entry (untrusted locally) while keeping an
 * exportable removal tombstone.
 */
export function keyStatus(entry: Pick<TrustedKey, "expiresAt" | "revokedAt" | "revokedReason">, nowMs: number = nowMilliseconds()): TrustedKeyStatus {
	if (entry.revokedAt !== undefined) {
		return { state: "revoked", reason: entry.revokedReason ? `revoked at ${entry.revokedAt}: ${entry.revokedReason}` : `revoked at ${entry.revokedAt}` };
	}
	if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= nowMs) {
		return { state: "expired", reason: `expired at ${entry.expiresAt}` };
	}
	return { state: "trusted" };
}

/**
 * Check a stored rotation record against the rotated-away public key.
 * Returns `false` (not an error) when the signature does not verify; the
 * caller reports the unverified chain but trust still rests on the pin.
 */
export const verifyRotation = verifyTrustRotation;

/**
 * Write one entry through a temp file. A rewritten entry keeps its permission
 * bits, so an operator who tightened them is not silently overruled. With
 * `exclusive`, an existing file is never replaced.
 */
async function writeEntryFile(
	directory: string,
	name: string,
	stored: StoredTrustedKey,
	options: { exclusive?: boolean } = {},
): Promise<string> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const target = entryPath(directory, name);
	const existing = await lstat(target).catch(() => undefined);
	const temporary = join(directory, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		await writeFile(temporary, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o644, flag: "wx" });
		if (options.exclusive) {
			// Unlike rename, link fails when the target exists.
			await link(temporary, target);
			await rm(temporary, { force: true });
		} else {
			if (existing?.isFile()) await chmod(temporary, existing.mode & 0o777);
			await rename(temporary, target);
		}
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	return target;
}

function storedRecord(record: TrustRecord): StoredTrustedKey {
	return {
		format: KEYRING_FORMAT,
		name: record.name,
		alg: "Ed25519",
		publicKey: record.publicKey,
		addedAt: record.addedAt,
		...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
		...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
		...(record.revokedReason ? { revokedReason: record.revokedReason } : {}),
		...(record.removedAt ? { removedAt: record.removedAt } : {}),
		...(record.rotatedTo ? { rotatedTo: record.rotatedTo } : {}),
		...(record.rotation ? { rotation: record.rotation } : {}),
	};
}

/**
 * Store the writes of a reviewed import plan, in the plan's order. Each entry
 * is atomic; a new one never replaces a file that appeared meanwhile.
 */
export async function applyTrustWrites(directory: string, writes: readonly TrustImportWrite[]): Promise<void> {
	for (const { op, record } of writes) {
		let exclusive = op === "add";
		if (exclusive) {
			const target = entryPath(directory, record.name);
			const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			});
			if (info?.isFile()) {
				let existing: TrustedKey | undefined;
				try {
					existing = decodeEntry(record.name, target, JSON.parse(await readFile(target, "utf8")));
				} catch {
					// A malformed entry is still protected by the exclusive add.
				}
				if (existing?.removedAt !== undefined) {
					if (existing.fingerprint === record.fingerprint) {
						// Same key: an explicit import/revocation or an approved
						// live re-pin supersedes the hidden removal tombstone.
						exclusive = false;
					} else {
						// Another key takes this name: keep the old key's removal
						// under a free name so it is never lost from exports.
						await preserveRemovedEntry(directory, existing, [record.name]);
					}
				}
			}
		}
		await writeEntryFile(directory, record.name, storedRecord(record), { exclusive });
	}
}

/** Move a hidden removal tombstone to a free name before its name is reused. */
async function preserveRemovedEntry(directory: string, entry: TrustedKey, extraNames: Iterable<string> = []): Promise<string> {
	const all = await listTrustedKeys(directory, { includeRemoved: true });
	const taken = new Set<string>(all.map((candidate) => candidate.name.toLowerCase()));
	for (const name of extraNames) taken.add(name.toLowerCase());
	const newName = displacedRemovalName(entry.name, entry.fingerprint, taken);
	await writeEntryFile(directory, newName, storedRecord({ ...entry, name: newName }), { exclusive: true });
	await rm(entry.file);
	return newName;
}

/** Rewrite an existing entry with rotated/revocation tombstones. */
async function updateEntry(entry: TrustedKey, changes: Partial<StoredTrustedKey>): Promise<TrustedKey> {
	const stored: StoredTrustedKey = { ...storedRecord(entry), ...changes };
	// JSON.stringify drops fields whose value is `undefined`, so a change of
	// `{ rotatedTo: undefined }` really clears the field.
	const target = await writeEntryFile(dirname(entry.file), entry.name, stored);
	return decodeEntry(entry.name, target, stored);
}

/**
 * Add `name` to the keyring. Existing names are refused unless `force`, and a
 * symlinked entry is never followed. The write is a temp file plus rename so a
 * crash cannot leave a half-written entry. `options.expiresAt` records an
 * expiry; re-trusting with `--force` writes a fresh entry without the old
 * revocation/rotation tombstones (an explicit re-pinning decision).
 */
export async function trustKey(
	directory: string,
	name: string,
	publicKeySpki: Uint8Array,
	force: boolean,
	options: KeyTrustOptions = {},
): Promise<TrustedKey> {
	assertKeyringName(name);
	const expiresAt = normalizeExpiresAt(options.expiresAt);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const target = entryPath(directory, name);
	const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (existing?.isSymbolicLink()) throw new Error(`refusing to replace symlinked trust store entry: ${target}`);
	const fingerprint = publicKeyFingerprint(publicKeySpki);
	let existingEntry: TrustedKey | undefined;
	if (existing?.isFile()) {
		try {
			existingEntry = decodeEntry(name, target, JSON.parse(await readFile(target, "utf8")));
		} catch {
			existingEntry = undefined;
		}
	}
	if (existingEntry?.removedAt !== undefined) {
		if (existingEntry.fingerprint === fingerprint) {
			// Same key: a live re-pin supersedes the stale removal tombstone.
		} else {
			// Another key takes the name: keep the old key's removal in exports.
			await preserveRemovedEntry(directory, existingEntry, [name]);
		}
	} else if (existing && !force) {
		throw new Error(`already trusted: ${name} (use --force)`);
	}
	const stored = storedEntry(name, publicKeySpki, { ...(expiresAt ? { expiresAt } : {}) });
	const file = await writeEntryFile(directory, name, stored);
	return {
		name,
		publicKeySpki,
		publicKey: stored.publicKey,
		fingerprint,
		addedAt: stored.addedAt,
		...(expiresAt ? { expiresAt } : {}),
		file,
	};
}

/**
 * Revoke `name`: keep the record as a visible tombstone so the key can never
 * satisfy trust again. `untrust` instead hides the record (untrusted locally)
 * but keeps an exportable removal tombstone. Already-revoked entries are
 * refused; re-pinning with `wm key trust --force` clears the tombstone
 * deliberately.
 */
export async function revokeKey(directory: string, name: string, reason?: string, nowMs: number = nowMilliseconds()): Promise<TrustedKey> {
	const entry = (await listTrustedKeys(directory)).find((candidate) => candidate.name === name);
	if (!entry) throw new Error(`not trusted: ${name}`);
	if (entry.revokedAt !== undefined) throw new Error(`already revoked: ${name} (at ${entry.revokedAt})`);
	const revokedAt = new Date(nowMs).toISOString();
	return updateEntry(entry, {
		revokedAt,
		...(reason !== undefined && reason !== "" ? { revokedReason: reason } : { revokedReason: undefined }),
	});
}

export interface RotationOptions extends KeyTrustOptions {
	/** Also revoke the old key (otherwise it stays trusted but marked rotated). */
	revokeOld?: boolean;
	/** Replace an existing entry named `newName`. */
	force?: boolean;
	/** Reason recorded when revoking the old key. */
	reason?: string;
}

export interface RotationResult {
	/** The newly trusted key. */
	trusted: TrustedKey;
	/** The old key after being marked `rotatedTo` (and optionally revoked). */
	previous: TrustedKey;
}

/**
 * Rotate `oldName` to a new key: the holder of the old private key signs a
 * canonical rotation payload covering the old and new fingerprints, the new
 * key is trusted under `newName` with that record, and the old entry is
 * marked `rotatedTo` (and revoked when `options.revokeOld`). The new key's
 * trust comes from being pinned here — the rotation record preserves a
 * verifiable *chain*, and is verified against the old key whenever the old
 * entry is present.
 */
export async function rotateKey(
	directory: string,
	oldName: string,
	newName: string,
	newPublicKeySpki: Uint8Array,
	oldSigning: { privateKey: CryptoKey; publicKeySpki: Uint8Array },
	options: RotationOptions = {},
): Promise<RotationResult> {
	assertKeyringName(newName);
	const keys = await listTrustedKeys(directory);
	const previous = keys.find((entry) => entry.name === oldName);
	if (!previous) throw new Error(`not trusted: ${oldName}`);
	const oldFingerprint = publicKeyFingerprint(oldSigning.publicKeySpki);
	if (oldFingerprint !== previous.fingerprint) {
		throw new Error(`the private key does not match trusted key "${oldName}" (fingerprint ${oldFingerprint}, expected ${previous.fingerprint})`);
	}
	if (oldFingerprint === publicKeyFingerprint(newPublicKeySpki)) {
		throw new Error("rotating to the same key changes nothing; generate a new key");
	}
	const signedAt = new Date(nowMilliseconds()).toISOString();
	const signature = await crypto.subtle.sign(
		"Ed25519",
		oldSigning.privateKey,
		rotationPayloadBytes(previous.fingerprint, publicKeyFingerprint(newPublicKeySpki), signedAt) as Uint8Array<ArrayBuffer>,
	);
	const trusted = await trustKey(directory, newName, newPublicKeySpki, options.force === true, {
		...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
	}).then((entry) =>
		updateEntry(entry, {
			rotation: {
				fromName: previous.name,
				fromFingerprint: previous.fingerprint,
				signedAt,
				signature: encodeBase64(new Uint8Array(signature)),
			},
		}),
	);
	const updatedPrevious = await updateEntry(previous, {
		rotatedTo: trusted.fingerprint,
		...(options.revokeOld
			? {
					revokedAt: signedAt,
					revokedReason: options.reason ?? `rotated to ${trusted.fingerprint}`,
				}
			: {}),
	});
	return { trusted, previous: updatedPrevious };
}

/**
 * Remove `name` from the keyring. A missing name is an error, not a no-op.
 *
 * The entry is rewritten as a hidden removal tombstone rather than deleted:
 * locally it is untrusted and absent from `wm key list`, while `wm key export`
 * carries it as a revocation so other machines stop trusting the key. A later
 * `wm key trust` of the same name (or a live re-pin of the same key) wins over
 * the stale tombstone.
 */
export async function untrustKey(directory: string, name: string, nowMs: number = nowMilliseconds()): Promise<string> {
	const target = entryPath(directory, name);
	const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!info) throw new Error(`not trusted: ${name}`);
	if (info.isDirectory()) throw new Error(`not a trust store entry: ${target}`);
	if (info.isSymbolicLink()) throw new Error(`refusing to replace symlinked trust store entry: ${target}`);
	let existing: TrustedKey;
	try {
		existing = decodeEntry(name, target, JSON.parse(await readFile(target, "utf8")));
	} catch (error) {
		throw new Error(`malformed trust store entry ${target}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (existing.removedAt !== undefined) throw new Error(`not trusted: ${name}`);
	await updateEntry(existing, { removedAt: new Date(nowMs).toISOString() });
	return target;
}
