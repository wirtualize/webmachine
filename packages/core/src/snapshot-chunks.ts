/**
 * Chunked storage for a compressed snapshot container.
 *
 * The manifest format and its checks live here, together with the buffered
 * helpers: `splitSnapshotChunks()` cuts a finished `KWZIP01` container into
 * bounded pieces and `joinSnapshotChunks()` puts them back together. Both need
 * the complete container in memory. `snapshot-stream.ts` produces and consumes
 * the same format without ever holding the container.
 *
 * A split is described by a JSON manifest:
 *
 * ```json
 * {
 *   "format": "wmsnap-chunks/1",
 *   "containerBytes": 3975917,
 *   "chunkBytes": 1048576,
 *   "chunks": 4,
 *   "sha256": "<hex sha256 of the whole container>",
 *   "chunkSha256": ["<hex sha256 of chunk 0>", "..."],
 *   "rawBytes": 18974312,
 *   "createdAt": "2026-11-29T12:00:00.000Z"
 * }
 * ```
 *
 * Chunk `i` is `container.slice(i * chunkBytes, min((i + 1) * chunkBytes,
 * containerBytes))`, so every chunk except the last is exactly `chunkBytes`
 * long. The per-chunk hashes let `joinSnapshotChunks()` reject a damaged or
 * missing piece and name its index; the whole-container hash catches a
 * manifest that was paired with chunks from another split.
 *
 * `chunkRootSha256` is optional: a SHA-256 over the sizes and the ordered chunk
 * hashes (`snapshotChunkRoot()`). Streamed saves add it so a restore can prove
 * the chunk list is intact before it reads the first chunk.
 *
 * Chunks are returned as views into the input container, not copies. Callers
 * that keep only some chunks must copy them, otherwise the whole container
 * stays reachable. That includes IndexedDB: a structured clone of a view
 * serializes its entire underlying buffer, so storing the views as they are
 * writes the whole container once per chunk. Store `chunk.slice()`.
 */

import { SNAPSHOT_COMPRESSED_MAGIC, compressedSnapshotInfo, isCompressedSnapshotBytes } from "./snapshot-compression.js";

/** Text marker of the chunk manifest. */
export const SNAPSHOT_CHUNKS_FORMAT = "wmsnap-chunks/1";
/** Default chunk size: 4 MiB. */
export const SNAPSHOT_CHUNK_BYTES = 4 * 1024 * 1024;
/** Smallest accepted chunk size (4 KiB). */
export const SNAPSHOT_CHUNK_MIN_BYTES = 4 * 1024;
/** Largest accepted chunk size (64 MiB). */
export const SNAPSHOT_CHUNK_MAX_BYTES = 64 * 1024 * 1024;
/** Upper bound on the number of chunks in one manifest. */
export const SNAPSHOT_CHUNK_MAX_CHUNKS = 1024 * 1024;
/**
 * The compressed container wraps a raw encoding whose length is a u32
 * (ADR-0009), so the container itself cannot legitimately exceed that.
 */
export const SNAPSHOT_CHUNK_MAX_CONTAINER_BYTES = 0xffff_ffff;

const SHA256 = /^[0-9a-f]{64}$/;
const RAW_SNAPSHOT_PREFIX = "KWSNAP";
const encoder = new TextEncoder();
const rawPrefixBytes = encoder.encode(RAW_SNAPSHOT_PREFIX);

export interface SnapshotChunkManifest {
	format: typeof SNAPSHOT_CHUNKS_FORMAT;
	/** Size of the complete `KWZIP01` container in bytes. */
	containerBytes: number;
	/** Maximum size of each chunk; the last chunk may be shorter. */
	chunkBytes: number;
	/** Number of chunks; `Math.ceil(containerBytes / chunkBytes)`. */
	chunks: number;
	/** Lowercase hex SHA-256 of the whole container. */
	sha256: string;
	/** Lowercase hex SHA-256 of each chunk, in index order. */
	chunkSha256: string[];
	/** Raw snapshot size the container decompresses to, when known. */
	rawBytes?: number;
	/** ISO timestamp chosen by the caller (the split itself has no clock). */
	createdAt?: string;
	/** Lowercase hex `snapshotChunkRoot()` of this manifest; streamed saves write it. */
	chunkRootSha256?: string;
}

/** One chunk presented to `joinSnapshotChunks()`. */
export interface SnapshotChunk {
	index: number;
	bytes: Uint8Array;
}

/** A split container plus the manifest that describes it. */
export interface SplitSnapshotChunks {
	manifest: SnapshotChunkManifest;
	chunks: Uint8Array[];
}

export interface SplitSnapshotChunkOptions {
	/** Chunk size in bytes. Default 4 MiB; must be 4 KiB–64 MiB. */
	chunkBytes?: number;
	/** Optional ISO timestamp recorded in the manifest. */
	createdAt?: string;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
	if (bytes.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

export function bytesOf(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

function subtle(): SubtleCrypto {
	const implementation = globalThis.crypto?.subtle;
	if (!implementation) throw new Error("snapshot: chunked snapshots need WebCrypto SubtleCrypto (SHA-256)");
	return implementation;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(
		await subtle().digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
	);
	let hex = "";
	for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

function fail(path: string, message: string): never {
	throw new Error(`snapshot: invalid chunk manifest: ${path} ${message}`);
}

function positiveInteger(value: unknown, path: string, max: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		fail(path, "must be a positive integer");
	}
	if (value > max) fail(path, `must be at most ${max}`);
	return value;
}

/**
 * Validate an untrusted manifest value and return a normalized copy.
 *
 * The manifest is part of the stored snapshot's integrity boundary, so it is
 * checked before any chunk bytes are read: format marker, sizes, chunk count,
 * whole-container hash and one valid hash per chunk.
 */
export function validateSnapshotChunkManifest(value: unknown): SnapshotChunkManifest {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		fail("value", "must be an object");
	}
	const record = value as Record<string, unknown>;
	if (record.format !== SNAPSHOT_CHUNKS_FORMAT) {
		fail("format", `must be ${JSON.stringify(SNAPSHOT_CHUNKS_FORMAT)}`);
	}
	const containerBytes = positiveInteger(
		record.containerBytes,
		"containerBytes",
		SNAPSHOT_CHUNK_MAX_CONTAINER_BYTES,
	);
	const chunkBytes = positiveInteger(record.chunkBytes, "chunkBytes", SNAPSHOT_CHUNK_MAX_BYTES);
	if (chunkBytes < SNAPSHOT_CHUNK_MIN_BYTES) {
		fail("chunkBytes", `must be at least ${SNAPSHOT_CHUNK_MIN_BYTES}`);
	}
	const chunks = positiveInteger(record.chunks, "chunks", SNAPSHOT_CHUNK_MAX_CHUNKS);
	const expectedChunks = Math.ceil(containerBytes / chunkBytes);
	if (chunks !== expectedChunks) {
		fail("chunks", `must be ${expectedChunks} for ${containerBytes} bytes at ${chunkBytes} bytes per chunk (got ${chunks})`);
	}
	if (typeof record.sha256 !== "string" || !SHA256.test(record.sha256)) {
		fail("sha256", "must be a lowercase hex SHA-256");
	}
	if (!Array.isArray(record.chunkSha256)) {
		fail("chunkSha256", "must be an array of lowercase hex SHA-256 strings");
	}
	if (record.chunkSha256.length !== chunks) {
		fail("chunkSha256", `must have one hash per chunk (${chunks}); got ${record.chunkSha256.length}`);
	}
	const chunkSha256 = record.chunkSha256.map((digest, index) => {
		if (typeof digest !== "string" || !SHA256.test(digest)) {
			fail(`chunkSha256[${index}]`, "must be a lowercase hex SHA-256");
		}
		return digest;
	});
	const manifest: SnapshotChunkManifest = {
		format: SNAPSHOT_CHUNKS_FORMAT,
		containerBytes,
		chunkBytes,
		chunks,
		sha256: record.sha256,
		chunkSha256,
	};
	if (record.rawBytes !== undefined) {
		manifest.rawBytes = positiveInteger(record.rawBytes, "rawBytes", 0xffff_ffff);
	}
	if (record.createdAt !== undefined) {
		if (typeof record.createdAt !== "string" || record.createdAt.length > 64) {
			fail("createdAt", "must be an ISO timestamp string");
		}
		if (Number.isNaN(Date.parse(record.createdAt))) fail("createdAt", "must be an ISO timestamp string");
		manifest.createdAt = record.createdAt;
	}
	if (record.chunkRootSha256 !== undefined) {
		if (typeof record.chunkRootSha256 !== "string" || !SHA256.test(record.chunkRootSha256)) {
			fail("chunkRootSha256", "must be a lowercase hex SHA-256");
		}
		manifest.chunkRootSha256 = record.chunkRootSha256;
	}
	return manifest;
}

/** Length of chunk `index`: `chunkBytes`, or the remainder for the last one. */
export function snapshotChunkLength(manifest: SnapshotChunkManifest, index: number): number {
	return index === manifest.chunks - 1
		? manifest.containerBytes - manifest.chunkBytes * (manifest.chunks - 1)
		: manifest.chunkBytes;
}

/**
 * SHA-256 over the container's sizes, its whole-container hash and the ordered
 * chunk hashes: a one-level Merkle root. Each chunk is checked against its own
 * hash as it is read, so a matching root plus matching chunks proves the same
 * thing the whole-container hash does (every byte, their order and their
 * count) without a second pass over the container.
 */
export async function snapshotChunkRoot(manifest: SnapshotChunkManifest): Promise<string> {
	const text = [
		`${SNAPSHOT_CHUNKS_FORMAT} root`,
		manifest.containerBytes,
		manifest.chunkBytes,
		manifest.chunks,
		manifest.rawBytes ?? "",
		manifest.sha256,
		...manifest.chunkSha256,
	].join("\n");
	return sha256Hex(encoder.encode(text));
}

/** True when `value` is a valid chunk manifest (never throws). */
export function isSnapshotChunkManifest(value: unknown): value is SnapshotChunkManifest {
	try {
		validateSnapshotChunkManifest(value);
		return true;
	} catch {
		return false;
	}
}

/** Validate the caller's chunk size and timestamp. */
export function checkSnapshotChunkOptions(chunkBytes: number, createdAt: string | undefined): void {
	if (!Number.isSafeInteger(chunkBytes) || chunkBytes < SNAPSHOT_CHUNK_MIN_BYTES) {
		throw new Error(`snapshot: chunkBytes must be an integer of at least ${SNAPSHOT_CHUNK_MIN_BYTES} bytes`);
	}
	if (chunkBytes > SNAPSHOT_CHUNK_MAX_BYTES) {
		throw new Error(`snapshot: chunkBytes must be at most ${SNAPSHOT_CHUNK_MAX_BYTES} bytes`);
	}
	if (
		createdAt !== undefined &&
		(typeof createdAt !== "string" || createdAt.length > 64 || Number.isNaN(Date.parse(createdAt)))
	) {
		throw new Error("snapshot: createdAt must be an ISO timestamp string");
	}
}

/**
 * Split a finished compressed snapshot container into chunks.
 *
 * The input must be a `KWZIP01` container: a raw `KWSNAP` encoding has to be
 * compressed first (`snapshotCompressedBytes()` / `compressSnapshotBytes()`),
 * because chunking raw bytes would silently create a second storage format
 * with different restore semantics. The whole-container API is unchanged; a
 * join reproduces the exact input bytes.
 */
export async function splitSnapshotChunks(
	container: Uint8Array,
	options: SplitSnapshotChunkOptions = {},
): Promise<SplitSnapshotChunks> {
	const bytes = bytesOf(container);
	if (!bytes) throw new Error("snapshot: splitSnapshotChunks expects a Uint8Array");
	if (startsWith(bytes, rawPrefixBytes)) {
		throw new Error(
			"snapshot: raw snapshot bytes must be compressed first; use snapshotCompressedBytes() or compressSnapshotBytes() before splitting into chunks",
		);
	}
	if (!isCompressedSnapshotBytes(bytes)) {
		throw new Error(
			`snapshot: not a compressed snapshot container (expected magic ${JSON.stringify(SNAPSHOT_COMPRESSED_MAGIC)})`,
		);
	}
	// Validates the header (truncated/unsupported containers fail here, before
	// any hashing) and gives us the raw size for the manifest.
	const info = compressedSnapshotInfo(bytes);
	if (!info) throw new Error("snapshot: not a compressed snapshot container");
	if (bytes.byteLength > SNAPSHOT_CHUNK_MAX_CONTAINER_BYTES) {
		throw new Error(
			`snapshot: compressed container is too large to chunk (${bytes.byteLength} bytes; the limit is ${SNAPSHOT_CHUNK_MAX_CONTAINER_BYTES})`,
		);
	}

	const chunkBytes = options.chunkBytes ?? SNAPSHOT_CHUNK_BYTES;
	checkSnapshotChunkOptions(chunkBytes, options.createdAt);
	const count = Math.ceil(bytes.byteLength / chunkBytes);
	if (count > SNAPSHOT_CHUNK_MAX_CHUNKS) {
		throw new Error(
			`snapshot: ${count} chunks would exceed the ${SNAPSHOT_CHUNK_MAX_CHUNKS}-chunk limit; use a larger chunkBytes`,
		);
	}
	const chunks: Uint8Array[] = [];
	const chunkSha256: string[] = [];
	for (let index = 0; index < count; index++) {
		const start = index * chunkBytes;
		// Views, not copies: a caller that stores a piece must slice() it.
		const chunk = bytes.subarray(start, Math.min(start + chunkBytes, bytes.byteLength));
		chunks.push(chunk);
		chunkSha256.push(await sha256Hex(chunk));
	}

	const manifest: SnapshotChunkManifest = {
		format: SNAPSHOT_CHUNKS_FORMAT,
		containerBytes: bytes.byteLength,
		chunkBytes,
		chunks: count,
		sha256: await sha256Hex(bytes),
		chunkSha256,
		rawBytes: info.rawBytes,
		...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
	};
	return { manifest, chunks };
}

/** Chunks accepted by `joinSnapshotChunks()`: indexed entries, a Map, or the plain array a split returned. */
export type SnapshotChunkInput =
	| ReadonlyArray<Uint8Array>
	| ReadonlyArray<SnapshotChunk>
	| ReadonlyMap<number, Uint8Array>
	| Iterable<SnapshotChunk>;

function entriesOf(chunks: SnapshotChunkInput): SnapshotChunk[] {
	if (Array.isArray(chunks)) {
		const first = chunks[0] as unknown;
		// A plain `Uint8Array[]` (the split's own return shape) has implicit
		// indices; `{ index, bytes }[]` keeps explicit ordering information.
		if (chunks.length === 0 || bytesOf(first) !== undefined) {
			return (chunks as ReadonlyArray<Uint8Array>).map((bytes, index) => ({ index, bytes }));
		}
		return [...(chunks as ReadonlyArray<SnapshotChunk>)];
	}
	if (chunks instanceof Map) {
		return [...chunks.entries()].map(([index, bytes]) => ({ index, bytes }));
	}
	if (typeof (chunks as Iterable<SnapshotChunk>)?.[Symbol.iterator] !== "function") {
		throw new Error("snapshot: joinSnapshotChunks expects chunks, a Map, or an iterable of { index, bytes }");
	}
	return [...(chunks as Iterable<SnapshotChunk>)];
}

/**
 * Join chunks back into the exact compressed container.
 *
 * Strict by contract: the manifest is validated first, then chunks must be
 * the complete set, in index order, each the declared length and hash. A
 * missing, duplicated, out-of-order, extra or damaged chunk is rejected with
 * an error naming the index; the whole-container hash is checked at the end.
 */
export async function joinSnapshotChunks(
	manifestValue: unknown,
	chunks: SnapshotChunkInput,
): Promise<Uint8Array> {
	const manifest = validateSnapshotChunkManifest(manifestValue);
	const entries = entriesOf(chunks);
	const out = new Uint8Array(manifest.containerBytes);
	let expected = 0;
	let offset = 0;
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) {
			throw new Error(`snapshot: chunk entry ${expected} is not an { index, bytes } object`);
		}
		const { index } = entry;
		const bytes = bytesOf(entry.bytes);
		if (!Number.isSafeInteger(index) || index < 0 || index >= manifest.chunks) {
			throw new Error(
				`snapshot: unexpected extra chunk ${String(index)} (the manifest has ${manifest.chunks} chunks, 0-${manifest.chunks - 1})`,
			);
		}
		if (!bytes) throw new Error(`snapshot: chunk ${index} is not a byte array`);
		if (index < expected) {
			throw new Error(
				`snapshot: chunk ${index} is duplicated or out of order (chunk ${expected} was expected next)`,
			);
		}
		if (index > expected) {
			throw new Error(
				`snapshot: chunk ${expected} is missing or out of order (got chunk ${index} next)`,
			);
		}
		const expectedLength = snapshotChunkLength(manifest, index);
		if (bytes.byteLength !== expectedLength) {
			throw new Error(
				`snapshot: chunk ${index} is ${bytes.byteLength} bytes but the manifest says ${expectedLength}`,
			);
		}
		const digest = await sha256Hex(bytes);
		if (digest !== manifest.chunkSha256[index]) {
			throw new Error(
				`snapshot: chunk ${index} failed its SHA-256 check (expected ${manifest.chunkSha256[index]}, got ${digest})`,
			);
		}
		out.set(bytes, offset);
		offset += bytes.byteLength;
		expected++;
	}
	if (expected < manifest.chunks) {
		throw new Error(`snapshot: chunk ${expected} is missing (the manifest has ${manifest.chunks} chunks)`);
	}
	if (offset !== manifest.containerBytes) {
		throw new Error(
			`snapshot: chunks joined to ${offset} bytes but the manifest says ${manifest.containerBytes}`,
		);
	}
	const digest = await sha256Hex(out);
	if (digest !== manifest.sha256) {
		throw new Error(
			`snapshot: joined container failed its SHA-256 check (expected ${manifest.sha256}, got ${digest})`,
		);
	}
	const info = compressedSnapshotInfo(out);
	if (!info) throw new Error("snapshot: joined bytes are not a compressed snapshot container");
	if (manifest.rawBytes !== undefined && manifest.rawBytes !== info.rawBytes) {
		throw new Error(
			`snapshot: manifest says the container holds ${manifest.rawBytes} raw bytes but its header says ${info.rawBytes}`,
		);
	}
	return out;
}
