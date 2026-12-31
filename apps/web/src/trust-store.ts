/**
 * Browser-side author trust store for `.wmi` images.
 *
 * A manifest signature only proves that the manifest and the public key
 * embedded in it were produced together; an attacker who can rewrite the
 * manifest can replace both. Authorship is a separate, user-owned decision:
 * named Ed25519 public keys kept in this origin's IndexedDB
 * (`webmachine-trust`, object store `keys`).
 *
 * A record is `{ name, publicKey, fingerprint, addedAt }` plus optional
 * `expiresAt` / `revokedAt` / `revokedReason` metadata, keyed by the
 * lowercase-hex SHA-256 of the SPKI DER. The fingerprint is *always*
 * recomputed from `publicKey` when a record is read; a stored fingerprint is
 * never trusted. Expiry and revocation are evaluated against the clock at
 * match time (`matchTrustedKey`): such a key still matches by bytes so the UI
 * can name it, but it never satisfies `requireTrusted`. Names are restricted to a small alphabet and keys must import
 * as Ed25519 SPKI, so a corrupt or hand-edited record cannot silently become
 * a trust anchor.
 *
 * Removing a key keeps a hidden removal tombstone (`removedAt`) in the same
 * record: the key is untrusted and absent from `list`/`find` locally, while
 * bundle export turns the tombstone into a revocation. A live re-pin
 * overwrites it.
 *
 * Records can be moved to and from the CLI keyring as a trust bundle; the
 * format and merge rules live in the SDK (`trust-bundle.ts`, ADR-0017).
 *
 * The store contains public keys only. It is not encrypted, is scoped to one
 * browser origin (and profile), and anyone who can run script in this origin or
 * edit its IndexedDB can change it. Trust is trust-on-first-use: only pin a key
 * that reached you through a channel you trust.
 */
import {
	decodeBase64,
	displacedRemovalName,
	encodeBase64,
	importEd25519PublicKey,
	type TrustImportWrite,
	type TrustRecord,
	type TrustRotationRecord,
} from "@wirtualize/webmachine";

/** IndexedDB database and object store for the browser keyring. */
export const TRUST_DATABASE = "webmachine-trust";
export const TRUST_DATABASE_VERSION = 1;
export const TRUST_STORE = "keys";

/** Human-readable rule for trusted key names; matches the CLI keyring. */
export const TRUST_NAME_RULE = '1-64 letters, digits, ".", "_" or "-", starting with a letter or digit';

const TRUST_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const MAX_PUBLIC_KEY_BYTES = 1024;

export interface TrustedKey {
	name: string;
	/** Standard base64 SPKI DER. Public data, never a private key. */
	publicKey: string;
	/** SHA-256 of the SPKI DER, lowercase hex. Always recomputed on read. */
	fingerprint: string;
	addedAt: string;
	/** ISO instant after which the key no longer satisfies trust. */
	expiresAt?: string;
	/** ISO instant the key was revoked. A revoked key never satisfies trust. */
	revokedAt?: string;
	/** Reason recorded when the key was revoked. */
	revokedReason?: string;
	/**
	 * ISO instant the key was removed with the panel's remove action. Hidden
	 * from local trust and list, exported as a revocation. Never in a bundle.
	 */
	removedAt?: string;
	/** Fingerprint of the successor key, from a rotation made with the CLI. */
	rotatedTo?: string;
	/** The old key's signature endorsing this one, carried for re-export. */
	rotation?: TrustRotationRecord;
}

/** The subset the loader needs to match a manifest signer. */
export interface TrustedKeyInput {
	name: string;
	publicKey: string;
	/** Optional expiry/revocation carried by a full store record. */
	expiresAt?: string;
	revokedAt?: string;
	revokedReason?: string;
}

export function isTrustName(name: unknown): name is string {
	return typeof name === "string" && TRUST_NAME_PATTERN.test(name);
}

export function assertTrustName(name: unknown): string {
	if (!isTrustName(name)) throw new Error(`invalid trusted key name: use ${TRUST_NAME_RULE}`);
	return name;
}

export async function publicKeyFingerprint(publicKeySpki: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeySpki as Uint8Array<ArrayBuffer>));
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	let difference = 0;
	for (let index = 0; index < a.byteLength; index++) difference |= a[index]! ^ b[index]!;
	return difference === 0;
}

/** Strict base64 SPKI decoding. Shape/algorithm validation is separate. */
export function decodePublicKeySpki(publicKey: unknown): Uint8Array {
	if (typeof publicKey !== "string") throw new Error("trusted key has no publicKey");
	return decodeBase64(publicKey, MAX_PUBLIC_KEY_BYTES);
}

/**
 * Decode and import a trusted key as Ed25519 SPKI. Importing rejects a
 * truncated DER blob or a different algorithm before it can be stored.
 */
export async function validateTrustedPublicKey(publicKey: unknown): Promise<Uint8Array> {
	const spki = decodePublicKeySpki(publicKey);
	try {
		await importEd25519PublicKey(spki);
	} catch {
		throw new Error("trusted key is not an Ed25519 SPKI public key");
	}
	return spki;
}

/**
 * Find the trusted name whose SPKI bytes equal `publicKeySpki`.
 *
 * Fingerprints are recomputed by `publicKeyFingerprint`; callers pass the raw
 * bytes so a supplied fingerprint can never select a different key. This
 * returns the name even when the key is expired or revoked; use
 * `matchTrustedKey` when the trust decision itself matters.
 */
export function findTrustedKey(
	keys: readonly TrustedKeyInput[] | undefined,
	publicKeySpki: Uint8Array,
): string | undefined {
	return matchTrustedKey(keys, publicKeySpki)?.key.name;
}

export type TrustStatus = "trusted" | "expired" | "revoked";

export interface TrustEvaluation {
	key: TrustedKeyInput;
	status: TrustStatus;
	/** Human-readable why the key does not satisfy trust. */
	reason?: string;
}

/**
 * Evaluate a stored key's metadata against the clock. Revocation wins over
 * expiry. Revocation never lapses while the record exists.
 */
export function evaluateTrustedKey(
	key: Pick<TrustedKeyInput, "expiresAt" | "revokedAt" | "revokedReason">,
	nowMs: number = Date.now(),
): { status: TrustStatus; reason?: string } {
	if (key.revokedAt !== undefined) {
		if (Number.isNaN(Date.parse(key.revokedAt))) throw new Error("trusted key has an invalid revokedAt");
		return {
			status: "revoked",
			reason: key.revokedReason ? `revoked at ${key.revokedAt}: ${key.revokedReason}` : `revoked at ${key.revokedAt}`,
		};
	}
	if (key.expiresAt !== undefined) {
		const expires = Date.parse(key.expiresAt);
		if (Number.isNaN(expires)) throw new Error("trusted key has an invalid expiresAt");
		if (expires <= nowMs) return { status: "expired", reason: `expired at ${key.expiresAt}` };
	}
	return { status: "trusted" };
}

/** A hidden removal tombstone is not an active trust record. */
export function isRemovedTrustRecord(record: Pick<TrustedKey, "removedAt">): boolean {
	return record.removedAt !== undefined;
}

/**
 * Turn an active record into a hidden removal tombstone. Existing revocation
 * metadata is preserved so a revoked-then-removed key still exports its
 * revocation time and reason.
 */
export function removedTrustRecord(record: TrustedKey, nowMs: number = Date.now()): TrustedKey {
	return { ...record, removedAt: new Date(nowMs).toISOString() };
}

/**
 * Match a signing key against the trusted set and report the entry's current
 * status. An expired or revoked entry still matches by bytes (so the UI can
 * say "expired key (alice)") but is never `trusted`.
 */
export function matchTrustedKey(
	keys: readonly TrustedKeyInput[] | undefined,
	publicKeySpki: Uint8Array,
	nowMs: number = Date.now(),
): TrustEvaluation | undefined {
	if (!keys?.length) return undefined;
	for (const key of keys) {
		const name = assertTrustName(key?.name);
		let candidate: Uint8Array;
		try {
			candidate = decodePublicKeySpki(key.publicKey);
		} catch (error) {
			throw new Error(`invalid trusted key "${name}": ${error instanceof Error ? error.message : String(error)}`);
		}
		if (!equalBytes(candidate, publicKeySpki)) continue;
		return { key, ...evaluateTrustedKey(key, nowMs) };
	}
	return undefined;
}

/**
 * Validate a stored record and return it with the fingerprint recomputed from
 * the key. The record's own `fingerprint` value is deliberately ignored: a
 * corrupt or edited field must not become the identity used for lookup.
 */
export async function parseTrustedKeyRecord(value: unknown): Promise<TrustedKey> {
	if (typeof value !== "object" || value === null) throw new Error("malformed trust store entry");
	const record = value as Record<string, unknown>;
	const name = assertTrustName(record.name);
	if (typeof record.addedAt !== "string" || Number.isNaN(Date.parse(record.addedAt))) {
		throw new Error(`trusted key "${name}" has an invalid addedAt`);
	}
	const expiresAt = optionalTimestamp(record, "expiresAt", name);
	const revokedAt = optionalTimestamp(record, "revokedAt", name);
	const removedAt = optionalTimestamp(record, "removedAt", name);
	const spki = await validateTrustedPublicKey(record.publicKey);
	return {
		name,
		publicKey: encodeBase64(spki),
		fingerprint: await publicKeyFingerprint(spki),
		addedAt: new Date(record.addedAt).toISOString(),
		...(expiresAt ? { expiresAt } : {}),
		...(revokedAt ? { revokedAt } : {}),
		...(typeof record.revokedReason === "string" ? { revokedReason: record.revokedReason } : {}),
		...(removedAt ? { removedAt } : {}),
		...rotationMetadata(record),
	};
}

/**
 * Rotation history is informational and grants nothing, so a damaged field is
 * dropped rather than discarding the record (and any revocation it holds).
 */
function rotationMetadata(record: Record<string, unknown>): Pick<TrustedKey, "rotatedTo" | "rotation"> {
	const out: Pick<TrustedKey, "rotatedTo" | "rotation"> = {};
	if (typeof record.rotatedTo === "string" && FINGERPRINT_PATTERN.test(record.rotatedTo)) out.rotatedTo = record.rotatedTo;
	const value = record.rotation as Partial<TrustRotationRecord> | null | undefined;
	if (
		value &&
		isTrustName(value.fromName) &&
		typeof value.fromFingerprint === "string" &&
		FINGERPRINT_PATTERN.test(value.fromFingerprint) &&
		typeof value.signedAt === "string" &&
		!Number.isNaN(Date.parse(value.signedAt)) &&
		typeof value.signature === "string"
	) {
		out.rotation = {
			fromName: value.fromName,
			fromFingerprint: value.fromFingerprint,
			signedAt: new Date(value.signedAt).toISOString(),
			signature: value.signature,
		};
	}
	return out;
}

function optionalTimestamp(record: Record<string, unknown>, field: string, name: string): string | undefined {
	const value = record[field];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
		throw new Error(`trusted key "${name}" has an invalid ${field}`);
	}
	return new Date(value).toISOString();
}

export interface TrustStore {
	/** Valid records sorted by name. Records that fail validation are skipped. */
	list(): Promise<TrustedKey[]>;
	/** The record stored under this recomputed fingerprint, if any. */
	find(fingerprint: string): Promise<TrustedKey | undefined>;
	/** The record whose key equals this SPKI, if any. */
	findByPublicKey(publicKey: string): Promise<TrustedKey | undefined>;
	/**
	 * Validate and store a key, refusing a name already used by another key.
	 * Re-pinning clears any previous expiry/revocation (a fresh decision).
	 */
	trust(name: string, publicKey: string, options?: { expiresAt?: string }): Promise<TrustedKey>;
	/** Mark a record revoked (kept as a tombstone). Returns `undefined` if absent. */
	revoke(fingerprint: string, reason?: string): Promise<TrustedKey | undefined>;
	/**
	 * Remove a record by fingerprint, keeping a hidden removal tombstone for
	 * export. Returns false when it was absent.
	 */
	untrust(fingerprint: string): Promise<boolean>;
	/** Active records plus hidden removal tombstones, for bundle export. */
	exportRecords(): Promise<TrustedKey[]>;
	/** The active records plus an opaque token for the exact stored state. */
	snapshot(): Promise<{ keys: TrustedKey[]; token: string }>;
	/**
	 * Apply a reviewed import plan in one transaction. Nothing is written if the
	 * store changed since `snapshot()` returned `token`, or if an `add` would
	 * replace a stored record (including one too damaged to list).
	 */
	applyImport(writes: readonly TrustImportWrite[], token: string): Promise<void>;
	close(): void;
}

/** Only the fields a record stores, whatever else the object carries. */
function storedRecord(record: TrustRecord): TrustedKey {
	const { name, publicKey, fingerprint, addedAt, expiresAt, revokedAt, revokedReason, removedAt, rotatedTo, rotation } = record;
	return {
		name,
		publicKey,
		fingerprint,
		addedAt,
		...(expiresAt !== undefined ? { expiresAt } : {}),
		...(revokedAt !== undefined ? { revokedAt } : {}),
		...(revokedReason !== undefined ? { revokedReason } : {}),
		...(removedAt !== undefined ? { removedAt } : {}),
		...(rotatedTo !== undefined ? { rotatedTo } : {}),
		...(rotation !== undefined ? { rotation } : {}),
	};
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase | undefined> {
	return new Promise((resolve) => {
		let request: IDBOpenDBRequest;
		try {
			request = factory.open(TRUST_DATABASE, TRUST_DATABASE_VERSION);
		} catch {
			resolve(undefined);
			return;
		}
		request.onupgradeneeded = () => {
			const database = request.result;
			if (!database.objectStoreNames.contains(TRUST_STORE)) database.createObjectStore(TRUST_STORE);
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(undefined);
		request.onblocked = () => resolve(undefined);
	});
}

class BrowserTrustStore implements TrustStore {
	private readonly database: IDBDatabase;

	constructor(database: IDBDatabase) {
		this.database = database;
	}

	private run<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
		return new Promise((resolve, reject) => {
			let result: T;
			const transaction = this.database.transaction(TRUST_STORE, mode);
			const request = operation(transaction.objectStore(TRUST_STORE));
			request.onsuccess = () => {
				result = request.result;
			};
			request.onerror = () => reject(request.error ?? new Error("trust store request failed"));
			transaction.oncomplete = () => resolve(result);
			transaction.onerror = () => reject(transaction.error ?? new Error("trust store transaction failed"));
			transaction.onabort = () => reject(transaction.error ?? new Error("trust store transaction aborted"));
		});
	}

	async list(): Promise<TrustedKey[]> {
		return (await this.snapshot()).keys;
	}

	private async parseAll(): Promise<{ keys: TrustedKey[]; raw: unknown[] }> {
		const raw = await this.run<unknown[]>("readonly", (store) => store.getAll());
		const keys: TrustedKey[] = [];
		for (const value of raw) {
			try {
				keys.push(await parseTrustedKeyRecord(value));
			} catch {
				// A malformed entry is ignored: it never matches a signer, and one
				// corrupt record must not make the whole store unusable.
			}
		}
		keys.sort((a, b) => a.name.localeCompare(b.name) || a.fingerprint.localeCompare(b.fingerprint));
		return { keys, raw };
	}

	async snapshot(): Promise<{ keys: TrustedKey[]; token: string }> {
		const { keys, raw } = await this.parseAll();
		return { keys: keys.filter((key) => !isRemovedTrustRecord(key)), token: JSON.stringify(raw) };
	}

	async exportRecords(): Promise<TrustedKey[]> {
		return (await this.parseAll()).keys;
	}

	applyImport(writes: readonly TrustImportWrite[], token: string): Promise<void> {
		return new Promise((resolve, reject) => {
			let failure: Error | undefined;
			const transaction = this.database.transaction(TRUST_STORE, "readwrite");
			const store = transaction.objectStore(TRUST_STORE);
			const current = store.getAll();
			// The requests are issued from this callback so the check and the
			// writes share one transaction.
			current.onsuccess = () => {
				if (JSON.stringify(current.result) !== token) {
					failure = new Error("the trust store changed since the review; review the bundle again");
					transaction.abort();
					return;
				}
				const taken = new Set<string>();
				for (const value of current.result) {
					const old = value as { name?: unknown } | null;
					if (old && typeof old === "object" && typeof old.name === "string") taken.add(old.name.toLowerCase());
				}
				for (const { record } of writes) taken.add(record.name.toLowerCase());
				const handled = new Set<string>();
				for (const { op, record } of writes) {
					// A hidden removal tombstone with the same fingerprint is superseded
					// by the imported record. One holding this name for another key is
					// displaced to a free name so the old key's removal still exports.
					for (const value of current.result) {
						const old = value as { fingerprint?: unknown; name?: unknown; removedAt?: unknown } | null;
						if (!old || typeof old !== "object" || old.removedAt === undefined) continue;
						if (typeof old.fingerprint !== "string" || handled.has(old.fingerprint)) continue;
						if (old.fingerprint === record.fingerprint) {
							store.delete(old.fingerprint);
							handled.add(old.fingerprint);
						} else if (typeof old.name === "string" && old.name.toLowerCase() === record.name.toLowerCase()) {
							const newName = displacedRemovalName(old.name, old.fingerprint, taken);
							taken.add(newName.toLowerCase());
							store.put({ ...old, name: newName }, old.fingerprint);
							handled.add(old.fingerprint);
						}
					}
					if (op === "add") store.add(storedRecord(record), record.fingerprint);
					else store.put(storedRecord(record), record.fingerprint);
				}
			};
			transaction.oncomplete = () => resolve();
			const failed = () => reject(failure ?? transaction.error ?? new Error("trust store import failed"));
			transaction.onerror = failed;
			transaction.onabort = failed;
		});
	}

	async find(fingerprint: string): Promise<TrustedKey | undefined> {
		if (!FINGERPRINT_PATTERN.test(fingerprint)) return undefined;
		const value = await this.run<unknown>("readonly", (store) => store.get(fingerprint));
		if (value === undefined) return undefined;
		try {
			const key = await parseTrustedKeyRecord(value);
			// Never return a record whose recomputed identity differs from the
			// key it was stored under. A hidden removal tombstone is not active.
			return key.fingerprint === fingerprint && !isRemovedTrustRecord(key) ? key : undefined;
		} catch {
			return undefined;
		}
	}

	async findByPublicKey(publicKey: string): Promise<TrustedKey | undefined> {
		const spki = await validateTrustedPublicKey(publicKey);
		return this.find(await publicKeyFingerprint(spki));
	}

	async trust(name: string, publicKey: string, options?: { expiresAt?: string }): Promise<TrustedKey> {
		const keyName = assertTrustName(name);
		const spki = await validateTrustedPublicKey(publicKey);
		const fingerprint = await publicKeyFingerprint(spki);
		let expiresAt: string | undefined;
		if (options?.expiresAt !== undefined) {
			if (typeof options.expiresAt !== "string" || Number.isNaN(Date.parse(options.expiresAt))) {
				throw new Error(`trusted key "${keyName}" has an invalid expiresAt`);
			}
			expiresAt = new Date(options.expiresAt).toISOString();
		}
		const existing = await this.list();
		const sameName = existing.find((key) => key.name === keyName);
		if (sameName && sameName.fingerprint !== fingerprint) {
			throw new Error(`a different key is already trusted as "${keyName}"`);
		}
		const previous = existing.find((key) => key.fingerprint === fingerprint);
		const record: TrustedKey = {
			name: keyName,
			publicKey: encodeBase64(spki),
			fingerprint,
			addedAt: previous?.addedAt ?? new Date().toISOString(),
			...(expiresAt ? { expiresAt } : {}),
		};
		// Re-pinning the same key wins over its stale removal tombstone. If
		// another key's hidden removal tombstone holds this name, displace it to
		// a free name so the old key's removal is never lost from exports.
		const all = await this.exportRecords();
		const taken = new Set(all.map((key) => key.name.toLowerCase()));
		taken.add(keyName.toLowerCase());
		const displaced: TrustedKey[] = [];
		for (const old of all) {
			if (!isRemovedTrustRecord(old) || old.fingerprint === fingerprint) continue;
			if (old.name.toLowerCase() !== keyName.toLowerCase()) continue;
			const newName = displacedRemovalName(old.name, old.fingerprint, taken);
			taken.add(newName.toLowerCase());
			displaced.push({ ...old, name: newName });
		}
		await this.run("readwrite", (store) => {
			for (const old of displaced) store.put(old, old.fingerprint);
			return store.put(record, fingerprint);
		});
		return record;
	}

	/** Mark a record revoked. The record is kept as a durable tombstone. */
	async revoke(fingerprint: string, reason?: string): Promise<TrustedKey | undefined> {
		const record = await this.find(fingerprint);
		if (!record) return undefined;
		const revoked: TrustedKey = {
			...record,
			revokedAt: new Date().toISOString(),
			...(reason ? { revokedReason: reason } : {}),
		};
		await this.run("readwrite", (store) => store.put(revoked, fingerprint));
		return revoked;
	}

	async untrust(fingerprint: string): Promise<boolean> {
		if (!FINGERPRINT_PATTERN.test(fingerprint)) throw new Error("invalid trusted key fingerprint");
		const record = await this.find(fingerprint);
		if (!record) return false;
		await this.run("readwrite", (store) => store.put(removedTrustRecord(record), fingerprint));
		return true;
	}

	close(): void {
		this.database.close();
	}
}

/**
 * Open the origin's trust store. Returns `undefined` when IndexedDB is missing
 * or cannot be opened, so the page can still run with an empty trust set.
 */
export async function openTrustStore(factory?: IDBFactory): Promise<TrustStore | undefined> {
	const databaseFactory =
		factory ?? (typeof indexedDB === "undefined" ? undefined : indexedDB);
	if (!databaseFactory) return undefined;
	const database = await openDatabase(databaseFactory);
	return database ? new BrowserTrustStore(database) : undefined;
}
