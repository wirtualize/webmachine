/**
 * Trust bundles: author trust carried between keyrings in a file (ADR-0017).
 *
 * The CLI keyring and the browser's per-origin store hold the same `wm-trust/1`
 * records. A bundle moves those records by hand. This module is the only
 * parser, validator and merge implementation; both sides call it and only
 * differ in how they store the result.
 *
 * A bundle is unsigned and untrusted input. Merging is monotonic for distrust:
 * revocations and earlier expiries apply on their own, while anything that
 * would grant trust (a new key, a later expiry) stays pending until the user
 * names that key's fingerprint.
 */
import { decodeBase64, encodeBase64 } from "./base64.js";
import { importEd25519PublicKey } from "./signature.js";

export const TRUST_BUNDLE_FORMAT = "wm-trust-bundle";
export const TRUST_BUNDLE_VERSION = 1;
/**
 * Caps on a bundle, checked before JSON parsing. An entry is about 300 bytes,
 * or 700 with a rotation record, so 1 MiB holds far more authors than a
 * hand-managed keyring has while bounding what a hostile file can make either
 * side allocate and verify.
 */
export const TRUST_BUNDLE_MAX_BYTES = 1024 * 1024;
export const TRUST_BUNDLE_MAX_ENTRIES = 1024;
/** Longest revocation reason, in UTF-16 code units. */
export const TRUST_BUNDLE_MAX_REASON = 256;

/** Payload signed by the old key during rotation; covered bytes are exact. */
export const ROTATION_FORMAT = "webmachine-key-rotation/v1";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
/** DER header of an Ed25519 SubjectPublicKeyInfo; 32 key bytes follow. */
const SPKI_PREFIX = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
/** PEM markers and the base64 opening of an Ed25519 PKCS#8 private key. */
const PRIVATE_KEY_MATERIAL = /PRIVATE KEY|MC4CAQAwBQYDK2Vw/;
/** C0/C1 controls, line separators and bidirectional overrides. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

export interface TrustRotationRecord {
	/** Name of the rotated-away key where the rotation was recorded. */
	fromName: string;
	fromFingerprint: string;
	signedAt: string;
	/** Base64 Ed25519 signature by the old key over `rotationPayloadBytes`. */
	signature: string;
}

/** One trusted key, as held by either store and as carried in a bundle. */
export interface TrustRecord {
	name: string;
	/** Base64 SPKI DER. Public data, never a private key. */
	publicKey: string;
	/** SHA-256 of the SPKI DER, lowercase hex. Never read from a file. */
	fingerprint: string;
	addedAt: string;
	expiresAt?: string;
	revokedAt?: string;
	revokedReason?: string;
	/**
	 * Local-only marker: the key was removed with `untrust` / the browser's
	 * remove action. It is hidden from local trust and exported as a revocation
	 * tombstone at this instant. Never serialized in a bundle.
	 */
	removedAt?: string;
	rotatedTo?: string;
	rotation?: TrustRotationRecord;
}

/** The exact bytes the old key signs for a rotation. */
export function rotationPayloadBytes(fromFingerprint: string, toFingerprint: string, signedAt: string): Uint8Array {
	return new TextEncoder().encode(
		`${ROTATION_FORMAT}\nfrom: ${fromFingerprint}\nto: ${toFingerprint}\nat: ${signedAt}\n`,
	);
}

/** `false`, never an error, when the record is not the old key's endorsement. */
export async function verifyTrustRotation(
	rotation: TrustRotationRecord,
	toFingerprint: string,
	oldPublicKeySpki: Uint8Array,
): Promise<boolean> {
	try {
		const payload = rotationPayloadBytes(rotation.fromFingerprint, toFingerprint, rotation.signedAt);
		const signature = decodeBase64(rotation.signature, 1024);
		const key = await importEd25519PublicKey(oldPublicKeySpki);
		return await crypto.subtle.verify(
			"Ed25519",
			key,
			signature as Uint8Array<ArrayBuffer>,
			payload as Uint8Array<ArrayBuffer>,
		);
	} catch {
		return false;
	}
}

async function fingerprintOf(spki: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", spki as Uint8Array<ArrayBuffer>));
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

function byName(a: TrustRecord, b: TrustRecord): number {
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * A free key name for a hidden removal tombstone whose name is being reused by
 * another key, so the old key's removal is never lost from exports.
 */
export function displacedRemovalName(name: string, fingerprint: string, taken: Iterable<string>): string {
	const used = new Set<string>();
	for (const value of taken) used.add(value.toLowerCase());
	const stem = `${name.slice(0, 40)}.removed-${fingerprint.slice(0, 8)}`;
	let candidate = stem;
	for (let suffix = 2; used.has(candidate.toLowerCase()); suffix++) candidate = `${stem}-${suffix}`;
	return candidate;
}

/** The one byte representation of a set of entries. */
function canonicalText(entries: readonly TrustRecord[]): string {
	const bundle = {
		format: TRUST_BUNDLE_FORMAT,
		version: TRUST_BUNDLE_VERSION,
		entries: [...entries].sort(byName).map((entry) => ({
			name: entry.name,
			alg: "Ed25519",
			publicKey: entry.publicKey,
			addedAt: entry.addedAt,
			...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
			...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
			...(entry.revokedReason !== undefined ? { revokedReason: entry.revokedReason } : {}),
			...(entry.rotatedTo !== undefined ? { rotatedTo: entry.rotatedTo } : {}),
			...(entry.rotation !== undefined
				? {
						rotation: {
							fromName: entry.rotation.fromName,
							fromFingerprint: entry.rotation.fromFingerprint,
							signedAt: entry.rotation.signedAt,
							signature: entry.rotation.signature,
						},
					}
				: {}),
		})),
	};
	return `${JSON.stringify(bundle, null, 2)}\n`;
}

function reject(message: string): never {
	throw new Error(`invalid trust bundle: ${message}`);
}

function plainObject(value: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) reject(`${what} is not an object`);
	for (const field of Object.keys(value)) {
		if (!allowed.includes(field)) reject(`${what} has an unknown field ${JSON.stringify(field.slice(0, 40))}`);
	}
	return value as Record<string, unknown>;
}

function timestamp(value: unknown, what: string): string {
	if (typeof value !== "string" || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
		reject(`${what} is not a canonical ISO timestamp`);
	}
	return value;
}

function parseRotation(value: unknown, what: string): TrustRotationRecord {
	const record = plainObject(value, `${what} rotation`, ["fromName", "fromFingerprint", "signedAt", "signature"]);
	if (typeof record.fromName !== "string" || !NAME.test(record.fromName)) reject(`${what} rotation has an invalid fromName`);
	if (typeof record.fromFingerprint !== "string" || !FINGERPRINT.test(record.fromFingerprint)) {
		reject(`${what} rotation has an invalid fromFingerprint`);
	}
	try {
		decodeBase64(String(record.signature), 128);
	} catch {
		reject(`${what} rotation has an invalid signature encoding`);
	}
	return {
		fromName: record.fromName,
		fromFingerprint: record.fromFingerprint,
		signedAt: timestamp(record.signedAt, `${what} rotation signedAt`),
		signature: record.signature as string,
	};
}

const ENTRY_FIELDS = [
	"name",
	"alg",
	"publicKey",
	"addedAt",
	"expiresAt",
	"revokedAt",
	"revokedReason",
	"rotatedTo",
	"rotation",
] as const;

async function parseEntry(value: unknown, index: number): Promise<TrustRecord> {
	const record = plainObject(value, `entry ${index}`, ENTRY_FIELDS);
	const name = record.name;
	if (typeof name !== "string" || !NAME.test(name)) reject(`entry ${index} has an invalid name`);
	const what = `entry "${name}"`;
	if (record.alg !== "Ed25519") reject(`${what} has an unsupported algorithm`);
	let spki: Uint8Array;
	try {
		spki = decodeBase64(String(record.publicKey), 1024);
		if (spki.byteLength !== 44 || !SPKI_PREFIX.every((byte, offset) => spki[offset] === byte)) throw new Error("shape");
		if (encodeBase64(spki) !== record.publicKey) throw new Error("encoding");
		await importEd25519PublicKey(spki);
	} catch {
		reject(`${what} publicKey is not a base64 Ed25519 SPKI public key`);
	}
	const fingerprint = await fingerprintOf(spki);
	const reason = record.revokedReason;
	if (reason !== undefined) {
		if (record.revokedAt === undefined) reject(`${what} has a revokedReason but no revokedAt`);
		if (typeof reason !== "string" || reason.length > TRUST_BUNDLE_MAX_REASON || reason.search(UNPRINTABLE) !== -1) {
			reject(`${what} has an oversized or unprintable revokedReason`);
		}
	}
	const rotatedTo = record.rotatedTo;
	if (rotatedTo !== undefined && (typeof rotatedTo !== "string" || !FINGERPRINT.test(rotatedTo))) {
		reject(`${what} has an invalid rotatedTo`);
	}
	const rotation = record.rotation === undefined ? undefined : parseRotation(record.rotation, what);
	if (rotation?.fromFingerprint === fingerprint) reject(`${what} is rotated from itself`);
	return {
		name,
		publicKey: record.publicKey as string,
		fingerprint,
		addedAt: timestamp(record.addedAt, `${what} addedAt`),
		...(record.expiresAt !== undefined ? { expiresAt: timestamp(record.expiresAt, `${what} expiresAt`) } : {}),
		...(record.revokedAt !== undefined ? { revokedAt: timestamp(record.revokedAt, `${what} revokedAt`) } : {}),
		...(reason !== undefined ? { revokedReason: reason as string } : {}),
		...(rotatedTo !== undefined ? { rotatedTo: rotatedTo as string } : {}),
		...(rotation ? { rotation } : {}),
	};
}

/**
 * Parse a bundle, or throw. Nothing is partially accepted: unknown versions and
 * fields, duplicate names or keys, private key material, oversized input and
 * any byte that differs from the canonical form (which covers repeated JSON
 * keys) reject the whole file.
 */
export async function parseTrustBundle(input: string | Uint8Array): Promise<TrustRecord[]> {
	const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
	if (bytes.byteLength > TRUST_BUNDLE_MAX_BYTES) reject(`larger than ${TRUST_BUNDLE_MAX_BYTES} bytes`);
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		reject("not UTF-8");
	}
	if (PRIVATE_KEY_MATERIAL.test(text)) reject("it contains private key material");
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		reject("not JSON");
	}
	const header = parsed as { format?: unknown; version?: unknown } | null;
	if (header?.format !== TRUST_BUNDLE_FORMAT) reject(`not a ${TRUST_BUNDLE_FORMAT} file`);
	if (header.version !== TRUST_BUNDLE_VERSION) reject(`unsupported version ${String(header.version).slice(0, 20)}`);
	const bundle = plainObject(parsed, "bundle", ["format", "version", "entries"]);
	if (!Array.isArray(bundle.entries)) reject("entries is not an array");
	if (bundle.entries.length > TRUST_BUNDLE_MAX_ENTRIES) reject(`more than ${TRUST_BUNDLE_MAX_ENTRIES} entries`);

	const entries: TrustRecord[] = [];
	const names = new Set<string>();
	const keys = new Set<string>();
	for (const [index, value] of bundle.entries.entries()) {
		const entry = await parseEntry(value, index);
		if (names.has(entry.name)) reject(`duplicate name "${entry.name}"`);
		if (keys.has(entry.publicKey)) reject(`duplicate key in entry "${entry.name}"`);
		names.add(entry.name);
		keys.add(entry.publicKey);
		entries.push(entry);
	}
	if (canonicalText(entries) !== text) reject("not in canonical form (export it again instead of editing it)");
	return entries;
}

export interface TrustBundleExport {
	text: string;
	entries: TrustRecord[];
	warnings: string[];
}

function exportedReason(reason: string | undefined, name: string, warnings: string[]): string | undefined {
	if (reason === undefined) return undefined;
	let out = reason.replace(UNPRINTABLE, " ");
	if (PRIVATE_KEY_MATERIAL.test(out)) out = "[removed: looked like private key material]";
	if (out.length > TRUST_BUNDLE_MAX_REASON) out = out.slice(0, TRUST_BUNDLE_MAX_REASON);
	// Do not leave half of a surrogate pair at the cut.
	out = out.replace(/[\ud800-\udbff]$/, "");
	if (out !== reason) warnings.push(`revocation reason of "${name}" was shortened or cleaned`);
	return out;
}

/**
 * Turn a store's records into a bundle with one entry per public key.
 *
 * A keyring may pin one key under several names. The bundle must not lose a
 * revocation that way, so a key with any explicitly revoked pin is exported as
 * revoked even if another pin is still live. A hidden removal tombstone
 * (`removedAt`, from untrust/remove) is exported as a revocation when the key
 * has no live pin, but a live re-pin supersedes it. Otherwise the latest expiry
 * wins, which is what the exporting keyring enforces.
 */
export async function createTrustBundle(records: readonly TrustRecord[]): Promise<TrustBundleExport> {
	const groups = new Map<string, TrustRecord[]>();
	for (const record of [...records].sort(byName)) {
		const group = groups.get(record.publicKey);
		if (group) group.push(record);
		else groups.set(record.publicKey, [record]);
	}
	const warnings: string[] = [];
	const collapsed: TrustRecord[] = [];
	for (const group of groups.values()) {
		const revoked = group.filter((record) => record.revokedAt !== undefined);
		const live = group.filter((record) => record.revokedAt === undefined && record.removedAt === undefined);
		const removed = group.filter((record) => record.revokedAt === undefined && record.removedAt !== undefined);
		// An explicit revocation always travels. A removal tombstone is weaker:
		// a live re-pin of the same key wins over it, while with no live pin it is
		// exported as a revocation so untrust/remove still reaches other machines.
		const chosen = revoked[0] ?? live[0] ?? removed[0]!;
		if (revoked.length > 0 && live.length > 0) {
			warnings.push(
				`key ${chosen.fingerprint} is revoked as "${chosen.name}" but still pinned as "${live[0]!.name}"; it is exported as revoked`,
			);
		}
		let expiresAt = chosen.expiresAt;
		if (revoked.length === 0) {
			expiresAt = live.every((record) => record.expiresAt !== undefined)
				? live.map((record) => record.expiresAt!).sort().at(-1)
				: undefined;
		}
		const revokedAt = revoked.length > 0 ? chosen.revokedAt : live.length === 0 ? chosen.removedAt : undefined;
		const rotation = chosen.rotation ?? group.find((record) => record.rotation)?.rotation;
		const rotatedTo = chosen.rotatedTo ?? group.find((record) => record.rotatedTo)?.rotatedTo;
		const reason = exportedReason(chosen.revokedReason, chosen.name, warnings);
		collapsed.push({
			name: chosen.name,
			publicKey: chosen.publicKey,
			fingerprint: chosen.fingerprint,
			addedAt: chosen.addedAt || new Date(0).toISOString(),
			...(expiresAt !== undefined ? { expiresAt } : {}),
			...(revokedAt !== undefined ? { revokedAt } : {}),
			...(revokedAt !== undefined && reason !== undefined ? { revokedReason: reason } : {}),
			...(rotatedTo !== undefined ? { rotatedTo } : {}),
			...(rotation ? { rotation } : {}),
		});
	}
	const text = canonicalText(collapsed);
	// Never hand out a file the other side would refuse.
	const entries = await parseTrustBundle(text);
	return { text, entries, warnings };
}

/** What the old key's signature on an incoming rotation record turned out to be. */
export type TrustRotationCheck = "verified" | "invalid-signature" | "old-key-unknown" | "old-key-not-trusted";

export type TrustImportAction =
	| "add"
	| "add-revoked"
	| "revoke"
	| "shorten-expiry"
	| "extend-expiry"
	| "record-rotation";

export interface TrustImportItem {
	action: TrustImportAction;
	/** `apply` happens on import; the other two wait for the user. */
	status: "apply" | "needs-approval" | "needs-name";
	/** Name in the local store (for a new key, the name it would get). */
	name: string;
	fingerprint: string;
	/** Name the bundle used, when it differs from `name`. */
	bundleName?: string;
	/** Resulting expiry; absent means the key never expires. */
	expiresAt?: string;
	previousExpiresAt?: string;
	revokedAt?: string;
	revokedReason?: string;
	/** Present when the entry carries a rotation record. */
	rotation?: TrustRotationCheck;
	rotatedFrom?: string;
	/** The local entry that already holds `name` with a different key. */
	conflictsWith?: { name: string; fingerprint: string };
}

export interface TrustImportNote {
	name: string;
	fingerprint: string;
	note: string;
}

export interface TrustImportWrite {
	/** `add` must never replace an existing record. */
	op: "add" | "update";
	record: TrustRecord;
}

export interface TrustImportPlan {
	items: TrustImportItem[];
	notes: TrustImportNote[];
	/** Exactly the changes `apply` items make, in a safe order. */
	writes: TrustImportWrite[];
	/** Items that need a decision before they can happen. */
	pending: number;
}

export interface TrustImportDecisions {
	/** Fingerprints of new keys the user chose to trust. */
	trust?: Iterable<string>;
	/** Fingerprints whose expiry the user agreed to lift or move later. */
	extend?: Iterable<string>;
	/** Local names for incoming keys, by fingerprint. */
	rename?: ReadonlyMap<string, string>;
}

function trustedAt(record: TrustRecord, nowMs: number): boolean {
	return (
		record.revokedAt === undefined &&
		record.removedAt === undefined &&
		(record.expiresAt === undefined || Date.parse(record.expiresAt) > nowMs)
	);
}

/**
 * Work out what importing `incoming` into `local` would do. Pure: nothing is
 * stored. `local` may pin one key under several names; `incoming` must come
 * from `parseTrustBundle`.
 *
 * | incoming        | local              | result                              |
 * |-----------------|--------------------|-------------------------------------|
 * | revoked         | live (every pin)   | revoke, automatically               |
 * | revoked         | unknown            | store the tombstone, automatically  |
 * | revoked or live | revoked            | stays revoked                       |
 * | earlier expiry  | live               | shorten, automatically              |
 * | later or none   | live with expiry   | extend only if named in `extend`    |
 * | live            | unknown            | add only if named in `trust`        |
 * | live, name used | name has other key | add only under another name         |
 */
export async function planTrustImport(
	local: readonly TrustRecord[],
	incoming: readonly TrustRecord[],
	decisions: TrustImportDecisions = {},
	nowMs: number = Date.now(),
): Promise<TrustImportPlan> {
	const trust = new Set(decisions.trust);
	const extend = new Set(decisions.extend);
	const rename = decisions.rename ?? new Map<string, string>();
	const offered = new Set(incoming.map((entry) => entry.fingerprint));
	for (const fingerprint of [...trust, ...extend, ...rename.keys()]) {
		if (!offered.has(fingerprint)) throw new Error(`no key with fingerprint ${fingerprint} in this bundle`);
	}
	for (const name of rename.values()) {
		if (!NAME.test(name)) throw new Error(`invalid trusted key name ${JSON.stringify(name.slice(0, 80))}`);
	}

	// A hidden removal tombstone is not an active local pin. Stores filter it
	// before calling us; filter here too so unfiltered callers cannot make a
	// removed key look live or like a trusted rotation signer.
	const active = local.filter((record) => record.removedAt === undefined);

	// Case-insensitive: on a case-insensitive filesystem "Alice.json" and
	// "alice.json" are one file, so writing one would replace the other.
	const names = new Map(active.map((record) => [record.name.toLowerCase(), record]));
	const working = new Map(active.map((record) => [record.name, { ...record }]));
	const tightened = new Set<string>();
	const touched = new Set<string>();
	const added: TrustRecord[] = [];
	const items: TrustImportItem[] = [];
	const notes: TrustImportNote[] = [];

	/** Rotation records to judge once every trust change is decided. */
	const rotations: Array<{ entry: TrustRecord; records: TrustRecord[]; added?: TrustImportItem }> = [];

	for (const entry of incoming) {
		const { fingerprint } = entry;
		const pins = [...working.values()].filter((record) => record.fingerprint === fingerprint);
		if (pins.length > 0) {
			if (!pins.some((pin) => pin.name === entry.name)) {
				notes.push({
					name: pins[0]!.name,
					fingerprint,
					note: `already pinned here as "${pins.map((pin) => pin.name).join('", "')}"; the bundle's name "${entry.name}" is ignored`,
				});
			}
			const live = pins.filter((pin) => pin.revokedAt === undefined);
			if (entry.revokedAt !== undefined) {
				for (const pin of live) {
					pin.revokedAt = entry.revokedAt;
					if (entry.revokedReason !== undefined) pin.revokedReason = entry.revokedReason;
					tightened.add(pin.name);
					items.push({
						action: "revoke",
						status: "apply",
						name: pin.name,
						fingerprint,
						revokedAt: entry.revokedAt,
						...(entry.revokedReason !== undefined ? { revokedReason: entry.revokedReason } : {}),
					});
				}
			} else if (live.length === 0) {
				notes.push({ name: pins[0]!.name, fingerprint, note: "stays revoked here; the bundle lists it as live" });
			} else {
				for (const pin of live) {
					const before = pin.expiresAt;
					const after = entry.expiresAt;
					if (before === after) continue;
					const shorter = after !== undefined && (before === undefined || Date.parse(after) < Date.parse(before));
					const apply = shorter || extend.has(fingerprint);
					items.push({
						action: shorter ? "shorten-expiry" : "extend-expiry",
						status: apply ? "apply" : "needs-approval",
						name: pin.name,
						fingerprint,
						...(after !== undefined ? { expiresAt: after } : {}),
						...(before !== undefined ? { previousExpiresAt: before } : {}),
					});
					if (!apply) continue;
					if (after === undefined) delete pin.expiresAt;
					else pin.expiresAt = after;
					(shorter ? tightened : touched).add(pin.name);
				}
			}
			if (entry.rotation && pins.every((pin) => pin.rotation === undefined)) rotations.push({ entry, records: pins });
			continue;
		}

		const revoked = entry.revokedAt !== undefined;
		let name = rename.get(fingerprint) ?? entry.name;
		const holder = names.get(name.toLowerCase());
		if (holder && revoked) {
			// Distrust must not be lost to a name clash, and a tombstone grants
			// nothing, so it takes a free name without asking.
			const stem = `${entry.name.slice(0, 40)}.revoked-${fingerprint.slice(0, 8)}`;
			name = stem;
			for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = `${stem}-${suffix}`;
		}
		const status = revoked ? "apply" : holder ? "needs-name" : trust.has(fingerprint) ? "apply" : "needs-approval";
		const item: TrustImportItem = {
			action: revoked ? "add-revoked" : "add",
			status,
			name,
			fingerprint,
			...(name !== entry.name ? { bundleName: entry.name } : {}),
			...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
			...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
			...(entry.revokedReason !== undefined ? { revokedReason: entry.revokedReason } : {}),
			...(status === "needs-name" ? { conflictsWith: { name: holder!.name, fingerprint: holder!.fingerprint } } : {}),
		};
		items.push(item);
		const job = entry.rotation && !revoked ? { entry, records: [] as TrustRecord[], added: item } : undefined;
		if (job) rotations.push(job);
		if (status !== "apply") continue;
		const record: TrustRecord = {
			name,
			publicKey: entry.publicKey,
			fingerprint,
			addedAt: entry.addedAt,
			...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
			...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
			...(entry.revokedReason !== undefined ? { revokedReason: entry.revokedReason } : {}),
		};
		job?.records.push(record);
		names.set(name.toLowerCase(), record);
		added.push(record);
	}

	// The old key must be trusted here: before this import (`wm key rotate
	// --revoke-old` revokes it in the same bundle) or once it is applied (both
	// keys approved together). Accepting both keeps a second import a no-op.
	const known = [...active, ...added];
	const signers = [...active, ...working.values(), ...added].filter((record) => trustedAt(record, nowMs));
	for (const { entry, records, added: item } of rotations) {
		const rotation = entry.rotation!;
		const signer = signers.find((record) => record.fingerprint === rotation.fromFingerprint);
		let check: TrustRotationCheck;
		if (!signer) {
			check = known.some((record) => record.fingerprint === rotation.fromFingerprint)
				? "old-key-not-trusted"
				: "old-key-unknown";
		} else {
			const spki = decodeBase64(signer.publicKey, 1024);
			check = (await verifyTrustRotation(rotation, entry.fingerprint, spki)) ? "verified" : "invalid-signature";
		}
		if (item) {
			item.rotation = check;
			item.rotatedFrom = rotation.fromFingerprint;
		}
		if (check !== "verified") {
			if (!item) {
				notes.push({ name: records[0]!.name, fingerprint: entry.fingerprint, note: `rotation record not applied: ${check}` });
			}
			continue;
		}
		for (const record of records) {
			record.rotation = { ...rotation, fromName: signer!.name };
			if (item) continue;
			touched.add(record.name);
			items.push({
				action: "record-rotation",
				status: "apply",
				name: record.name,
				fingerprint: entry.fingerprint,
				rotation: check,
				rotatedFrom: rotation.fromFingerprint,
			});
		}
		if (records.length === 0) continue;
		for (const record of [...working.values(), ...added]) {
			if (record.fingerprint !== rotation.fromFingerprint || record.rotatedTo !== undefined) continue;
			record.rotatedTo = entry.fingerprint;
			if (working.get(record.name) === record) touched.add(record.name);
		}
	}

	const update = (name: string): TrustImportWrite => ({ op: "update", record: working.get(name)! });
	const writes: TrustImportWrite[] = [
		// Tightenings first: an interrupted import must not leave only the grants.
		...[...tightened].map(update),
		...added.map((record): TrustImportWrite => ({ op: "add", record })),
		...[...touched].filter((name) => !tightened.has(name)).map(update),
	];
	return { items, notes, writes, pending: items.filter((item) => item.status !== "apply").length };
}
