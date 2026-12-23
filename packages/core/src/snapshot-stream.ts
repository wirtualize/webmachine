/**
 * Streaming snapshot save and restore.
 *
 * Save:    guest image -> KWSNAP1 records -> gzip -> bounded chunks -> sink
 * Restore: reader -> verified chunks -> gunzip -> KWSNAP1 records -> guest image
 *
 * The bytes are the existing formats (ADR-0009): the raw encoding equals
 * Unkernel's `encodeSnapshot()` byte for byte, it is wrapped in the same
 * `KWZIP01` container, and the pieces are described by the same
 * `wmsnap-chunks/1` manifest. Only the buffering differs: neither direction
 * ever holds the raw encoding or the compressed container.
 *
 * What is NOT bounded (ADR-0015): Unkernel 0.2.0 copies the guest's used pages
 * into `KernelSnapshot.memory` before a caller sees a snapshot, and resumes
 * only from a complete `KernelSnapshot.memory`. One guest image therefore
 * exists next to the machine in each direction. Everything this module adds on
 * top of that image is a fixed window.
 */

import { decodeSnapshot, encodeSnapshot } from "unkernel";
import type { KernelSnapshot } from "unkernel";
import { Sha256 } from "./sha256.js";
import {
	SNAPSHOT_CHUNK_BYTES,
	SNAPSHOT_CHUNKS_FORMAT,
	SNAPSHOT_CHUNK_MAX_CHUNKS,
	bytesOf,
	checkSnapshotChunkOptions,
	sha256Hex,
	snapshotChunkLength,
	snapshotChunkRoot,
	validateSnapshotChunkManifest,
	type SnapshotChunkManifest,
} from "./snapshot-chunks.js";
import {
	SNAPSHOT_COMPRESSED_HEADER_BYTES,
	compressedSnapshotHeader,
	compressedSnapshotInfo,
	gunzipPair,
	gzipPair,
	requireCompressionStreams,
} from "./snapshot-compression.js";

/** Unkernel's snapshot page: the unit of its raw records. */
const PAGE_BYTES = 64 * 1024;
/** A raw record: u32 page index, then the page. */
const RECORD_BYTES = 4 + PAGE_BYTES;
/** "KWSNAP1\n" and the u32 JSON header length. */
const RAW_FIXED_BYTES = 12;
/** Far above any real header (devices, disks, open 9p files); stops a corrupt length. */
const RAW_HEADER_MAX_BYTES = 64 * 1024 * 1024;
/**
 * Compressed bytes handed to the decompressor at a time. A browser's
 * DecompressionStream inflates one write completely before its reader runs, so
 * this (times deflate's maximum ratio of about 1032) bounds what one step can
 * put on the heap.
 */
const GUNZIP_WRITE_BYTES = 32 * 1024;
/** Let the event loop run (progress, input, timers) at least this often. */
const YIELD_MS = 40;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface SnapshotStreamProgress {
	/** `save` while encoding and storing, `restore` while reading and decoding. */
	phase: "save" | "restore";
	/** Raw snapshot bytes processed so far, and in total. */
	rawBytes: number;
	totalRawBytes: number;
	/** Compressed container bytes stored or read so far. */
	containerBytes: number;
	/** Chunks stored or verified so far. */
	chunks: number;
}

/**
 * Where a streamed save puts its chunks.
 *
 * `write()` is called once per chunk in index order, and the next chunk is not
 * produced until it settles. `bytes` is BORROWED: the buffer is reused for the
 * next chunk, so a sink that keeps chunks in memory must copy them. (IndexedDB
 * `put()` clones synchronously and needs no copy.)
 *
 * `commit()` runs once, after every chunk was written. Nothing written before
 * it may replace an older snapshot: publish the manifest here, atomically.
 *
 * `abort()` runs instead when the save fails, including after a commit whose
 * snapshot was given up; it should remove whatever this save stored.
 */
export interface SnapshotChunkSink {
	write(index: number, bytes: Uint8Array): void | Promise<void>;
	commit(manifest: SnapshotChunkManifest): void | Promise<void>;
	abort?(reason: unknown): void | Promise<void>;
}

/** Fetch chunk `index` for a streamed restore; undefined when it is missing. */
export type SnapshotChunkReader = (
	index: number,
) => Uint8Array | ArrayBuffer | undefined | null | Promise<Uint8Array | ArrayBuffer | undefined | null>;

export interface SnapshotStreamOptions {
	onProgress?: (progress: SnapshotStreamProgress) => void;
	signal?: AbortSignal;
}

export interface WriteSnapshotChunksOptions extends SnapshotStreamOptions {
	/** Chunk size in bytes. Default 4 MiB; must be 4 KiB–64 MiB. */
	chunkBytes?: number;
	/** Optional ISO timestamp recorded in the manifest. */
	createdAt?: string;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw signal.reason ?? new Error("snapshot: aborted");
}

/** A macrotask turn. Not `setTimeout`: a background tab throttles that to one per second. */
function nextTurn(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

/** Yields to the event loop when the last turn has run for `YIELD_MS`. */
function makeYielder(): () => Promise<void> | undefined {
	let last = performance.now();
	return () => {
		if (performance.now() - last < YIELD_MS) return undefined;
		return nextTurn().then(() => {
			last = performance.now();
		});
	};
}

/**
 * Push `source` through a transform and hand each output piece to `consume`,
 * with backpressure in both directions. Rejects with the first failure and
 * only after both sides have stopped, so no buffer is in use afterwards.
 */
async function pump(
	pair: ReadableWritablePair<Uint8Array, Uint8Array>,
	source: (write: (bytes: Uint8Array) => Promise<void>) => Promise<void>,
	consume: (bytes: Uint8Array) => void | Promise<void>,
): Promise<void> {
	const writer = pair.writable.getWriter();
	const reader = pair.readable.getReader();
	// The stream rejects these when it errors; the failure is reported below.
	writer.closed.catch(() => undefined);
	reader.closed.catch(() => undefined);
	let failure: { error: unknown } | undefined;
	const fail = (error: unknown): void => {
		if (failure) return;
		failure = { error };
		void writer.abort(error).catch(() => undefined);
		void reader.cancel(error).catch(() => undefined);
	};
	const feed = (async () => {
		await source(async (bytes) => {
			if (failure) throw failure.error;
			await writer.write(bytes);
		});
		if (!failure) await writer.close();
	})().catch(fail);
	const drain = (async () => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done || failure) return;
			await consume(value);
		}
	})().catch(fail);
	await Promise.all([feed, drain]);
	if (failure) throw (failure as { error: unknown }).error;
}

/* ---------- save ---------- */

/** Indices of the non-zero 64 KiB pages, in order: what `encodeSnapshot()` keeps. */
function usedPages(memory: Uint8Array): number[] {
	const words = new Int32Array(memory.buffer, memory.byteOffset, memory.byteLength / 4);
	const perPage = PAGE_BYTES / 4;
	const pages: number[] = [];
	for (let page = 0, start = 0; start < words.length; page++, start += perPage) {
		for (let i = start, end = start + perPage; i < end; i += 8) {
			if (
				words[i]! | words[i + 1]! | words[i + 2]! | words[i + 3]! |
				words[i + 4]! | words[i + 5]! | words[i + 6]! | words[i + 7]!
			) {
				pages.push(page);
				break;
			}
		}
	}
	return pages;
}

/**
 * Everything of the raw encoding before its page records. Unkernel writes the
 * header (for a snapshot without memory, which costs nothing), so fields this
 * SDK does not know are kept; only the two sizes are filled in afterwards.
 */
function rawPrefix(snapshot: KernelSnapshot, pages: number): Uint8Array {
	const empty = encodeSnapshot({ ...snapshot, memory: new Uint8Array(0) });
	const length = new DataView(empty.buffer, empty.byteOffset).getUint32(8, true);
	const header = JSON.parse(decoder.decode(empty.subarray(RAW_FIXED_BYTES, RAW_FIXED_BYTES + length))) as Record<
		string,
		unknown
	>;
	if (header.memoryBytes !== 0 || header.chunks !== 0) {
		throw new Error("snapshot: this Unkernel build encodes snapshots in a way the streaming encoder does not know");
	}
	header.memoryBytes = snapshot.memory.byteLength;
	header.chunks = pages;
	const text = encoder.encode(JSON.stringify(header));
	const rest = empty.subarray(RAW_FIXED_BYTES + length);
	const out = new Uint8Array(RAW_FIXED_BYTES + text.byteLength + rest.byteLength);
	out.set(empty.subarray(0, 8), 0);
	new DataView(out.buffer).setUint32(8, text.byteLength, true);
	out.set(text, RAW_FIXED_BYTES);
	out.set(rest, RAW_FIXED_BYTES + text.byteLength);
	return out;
}

/** Cuts a byte stream into chunks in one reused buffer, hashing as it goes. */
class ChunkWriter {
	readonly chunkSha256: string[] = [];
	containerBytes = 0;
	private readonly whole = new Sha256();
	private readonly buffer: Uint8Array;
	private filled = 0;

	constructor(
		private readonly sink: SnapshotChunkSink,
		private readonly chunkBytes: number,
		private readonly onChunk: () => void,
	) {
		this.buffer = new Uint8Array(chunkBytes);
	}

	async push(bytes: Uint8Array): Promise<void> {
		for (let offset = 0; offset < bytes.byteLength; ) {
			const take = Math.min(this.chunkBytes - this.filled, bytes.byteLength - offset);
			this.buffer.set(bytes.subarray(offset, offset + take), this.filled);
			this.filled += take;
			offset += take;
			if (this.filled === this.chunkBytes) await this.flush();
		}
	}

	async finish(): Promise<string> {
		if (this.filled > 0) await this.flush();
		return this.whole.digestHex();
	}

	private async flush(): Promise<void> {
		const index = this.chunkSha256.length;
		if (index >= SNAPSHOT_CHUNK_MAX_CHUNKS) {
			throw new Error(
				`snapshot: the container needs more than ${SNAPSHOT_CHUNK_MAX_CHUNKS} chunks; use a larger chunkBytes`,
			);
		}
		// A structured clone of a view stores its whole buffer, so a short last
		// chunk gets a buffer of its own size.
		const chunk = this.filled === this.chunkBytes ? this.buffer : this.buffer.slice(0, this.filled);
		this.whole.update(chunk);
		this.chunkSha256.push(await sha256Hex(chunk));
		await this.sink.write(index, chunk);
		this.containerBytes += chunk.byteLength;
		this.filled = 0;
		this.onChunk();
	}
}

/**
 * Compress a snapshot into `sink` piece by piece and return its manifest.
 *
 * On top of `snapshot` itself this holds one chunk buffer plus the gzip
 * stream's queues, whatever the guest's size. `sink.commit()` has completed
 * when this resolves; when it rejects, `sink.abort()` has run. Most callers
 * want `WebMachine.snapshotToChunks()`.
 */
export async function writeSnapshotChunks(
	snapshot: KernelSnapshot,
	sink: SnapshotChunkSink,
	options: WriteSnapshotChunksOptions = {},
): Promise<SnapshotChunkManifest> {
	try {
		const manifest = await encodeToSink(snapshot, sink, options);
		throwIfAborted(options.signal);
		await sink.commit(manifest);
		// A commit can outlive its deadline: the machine then runs on past the
		// stored state, so the snapshot must not survive.
		throwIfAborted(options.signal);
		return manifest;
	} catch (error) {
		try {
			await sink.abort?.(error);
		} catch {
			// The save already failed; its own error is the one to report.
		}
		throw error;
	}
}

async function encodeToSink(
	snapshot: KernelSnapshot,
	sink: SnapshotChunkSink,
	options: WriteSnapshotChunksOptions,
): Promise<SnapshotChunkManifest> {
	const chunkBytes = options.chunkBytes ?? SNAPSHOT_CHUNK_BYTES;
	checkSnapshotChunkOptions(chunkBytes, options.createdAt);
	requireCompressionStreams();
	throwIfAborted(options.signal);
	const { memory } = snapshot;
	if (memory.byteLength % PAGE_BYTES || memory.byteOffset % 4) {
		throw new Error("snapshot: guest memory must be whole 64 KiB pages");
	}

	const pages = usedPages(memory);
	const prefix = rawPrefix(snapshot, pages.length);
	const totalRawBytes = prefix.byteLength + pages.length * RECORD_BYTES;
	// Known before any page is compressed, so the container header is final.
	const header = compressedSnapshotHeader(totalRawBytes);

	let rawBytes = 0;
	const report = (): void =>
		options.onProgress?.({
			phase: "save",
			rawBytes,
			totalRawBytes,
			containerBytes: chunks.containerBytes,
			chunks: chunks.chunkSha256.length,
		});
	const chunks = new ChunkWriter(sink, chunkBytes, report);
	const breathe = makeYielder();
	// Stream classes refuse views of shared memory (a guest of 2 GiB or more).
	const shared = !(memory.buffer instanceof ArrayBuffer);

	report();
	await chunks.push(header);
	await pump(
		gzipPair(),
		async (write) => {
			await write(prefix);
			rawBytes += prefix.byteLength;
			for (const page of pages) {
				throwIfAborted(options.signal);
				const index = new Uint8Array(4);
				new DataView(index.buffer).setUint32(0, page, true);
				await write(index);
				const start = page * PAGE_BYTES;
				await write(shared ? memory.slice(start, start + PAGE_BYTES) : memory.subarray(start, start + PAGE_BYTES));
				rawBytes += RECORD_BYTES;
				const turn = breathe();
				if (turn) {
					report();
					await turn;
				}
			}
		},
		(bytes) => chunks.push(bytes),
	);
	const sha256 = await chunks.finish();
	const manifest: SnapshotChunkManifest = {
		format: SNAPSHOT_CHUNKS_FORMAT,
		containerBytes: chunks.containerBytes,
		chunkBytes,
		chunks: chunks.chunkSha256.length,
		sha256,
		chunkSha256: chunks.chunkSha256,
		rawBytes: totalRawBytes,
		...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
	};
	manifest.chunkRootSha256 = await snapshotChunkRoot(manifest);
	return manifest;
}

/* ---------- restore ---------- */

/**
 * Parses the raw encoding from arbitrary pieces, writing each page straight
 * into the guest image.
 */
class RawSnapshotReader {
	received = 0;
	private head = new Uint8Array(RAW_FIXED_BYTES);
	private headBytes = 0;
	private headerLength = -1;
	private snapshot: KernelSnapshot | undefined;
	private pagesLeft = 0;
	private lastPage = -1;
	private readonly index = new Uint8Array(4);
	private indexBytes = 0;
	private pageOffset = 0;
	private pageBytes = PAGE_BYTES;

	constructor(private readonly totalRawBytes: number) {}

	push(bytes: Uint8Array): void {
		this.received += bytes.byteLength;
		if (this.received > this.totalRawBytes) {
			throw new Error(
				`snapshot: compressed snapshot expands past the ${this.totalRawBytes} bytes its header declares (truncated or corrupt)`,
			);
		}
		let offset = 0;
		while (offset < bytes.byteLength) {
			if (!this.snapshot) offset += this.pushHead(bytes.subarray(offset));
			else if (this.pageBytes < PAGE_BYTES) {
				const take = Math.min(PAGE_BYTES - this.pageBytes, bytes.byteLength - offset);
				this.snapshot.memory.set(bytes.subarray(offset, offset + take), this.pageOffset + this.pageBytes);
				this.pageBytes += take;
				offset += take;
			} else {
				if (this.pagesLeft === 0) throw new Error("snapshot: data after the last page of the snapshot (corrupt)");
				this.index[this.indexBytes++] = bytes[offset++]!;
				if (this.indexBytes === 4) this.startPage(this.snapshot.memory.byteLength);
			}
		}
	}

	finish(): KernelSnapshot {
		if (this.received !== this.totalRawBytes) {
			throw new Error(
				`snapshot: decompressed ${this.received} bytes but the compressed header says ${this.totalRawBytes} (truncated or corrupt)`,
			);
		}
		if (!this.snapshot || this.pagesLeft > 0 || this.indexBytes > 0 || this.pageBytes < PAGE_BYTES) {
			throw new Error("snapshot: the snapshot ends inside its header or pages (truncated or corrupt)");
		}
		return this.snapshot;
	}

	private startPage(memoryBytes: number): void {
		const page = new DataView(this.index.buffer).getUint32(0, true);
		if (page <= this.lastPage || (page + 1) * PAGE_BYTES > memoryBytes) {
			throw new Error(`snapshot: page ${page} is out of order or outside the guest's memory (corrupt)`);
		}
		this.lastPage = page;
		this.pageOffset = page * PAGE_BYTES;
		this.pageBytes = 0;
		this.indexBytes = 0;
		this.pagesLeft--;
	}

	/** Collect the fixed part, then the JSON header, then the console input. */
	private pushHead(bytes: Uint8Array): number {
		const take = Math.min(this.head.byteLength - this.headBytes, bytes.byteLength);
		this.head.set(bytes.subarray(0, take), this.headBytes);
		this.headBytes += take;
		if (this.headBytes < this.head.byteLength) return take;
		if (this.headerLength < 0) {
			if (decoder.decode(this.head.subarray(0, 8)) !== "KWSNAP1\n") {
				throw new Error("snapshot: the compressed container did not decompress to an encoded snapshot");
			}
			this.headerLength = new DataView(this.head.buffer).getUint32(8, true);
			if (this.headerLength === 0 || this.headerLength > Math.min(RAW_HEADER_MAX_BYTES, this.totalRawBytes)) {
				throw new Error(`snapshot: the snapshot header claims ${this.headerLength} bytes (corrupt)`);
			}
			this.growHead(this.headerLength);
			return take;
		}
		const header = this.header();
		const inputBytes = header.inputBytes;
		const { chunks, memoryBytes } = header;
		if (
			!isCount(inputBytes) ||
			!isCount(chunks) ||
			!isCount(memoryBytes) ||
			memoryBytes % PAGE_BYTES ||
			chunks > memoryBytes / PAGE_BYTES ||
			RAW_FIXED_BYTES + this.headerLength + inputBytes + chunks * RECORD_BYTES !== this.totalRawBytes
		) {
			throw new Error("snapshot: the snapshot header does not match its size (corrupt)");
		}
		const wanted = RAW_FIXED_BYTES + this.headerLength + inputBytes;
		if (this.head.byteLength < wanted) {
			this.growHead(inputBytes);
			return take;
		}
		this.open(header, chunks);
		return take;
	}

	private header(): Record<string, unknown> {
		const text = decoder.decode(this.head.subarray(RAW_FIXED_BYTES, RAW_FIXED_BYTES + this.headerLength));
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw new Error("snapshot: the snapshot header is not valid JSON (corrupt)");
		}
		if (typeof value !== "object" || value === null) throw new Error("snapshot: the snapshot header is not an object (corrupt)");
		return value as Record<string, unknown>;
	}

	private growHead(bytes: number): void {
		const grown = new Uint8Array(this.head.byteLength + bytes);
		grown.set(this.head);
		this.head = grown;
	}

	/** Let Unkernel read its own header and allocate the (all zero) guest image. */
	private open(header: Record<string, unknown>, pages: number): void {
		const text = encoder.encode(JSON.stringify({ ...header, chunks: 0 }));
		const input = this.head.subarray(RAW_FIXED_BYTES + this.headerLength);
		const bytes = new Uint8Array(RAW_FIXED_BYTES + text.byteLength + input.byteLength);
		bytes.set(this.head.subarray(0, 8), 0);
		new DataView(bytes.buffer).setUint32(8, text.byteLength, true);
		bytes.set(text, RAW_FIXED_BYTES);
		bytes.set(input, RAW_FIXED_BYTES + text.byteLength);
		const snapshot = decodeSnapshot(bytes);
		const { memory } = snapshot;
		// A fresh view: Unkernel remembers, per array object, which pages it
		// decoded, and would skip every page written here as "known zero".
		snapshot.memory = new Uint8Array(memory.buffer, memory.byteOffset, memory.byteLength);
		this.snapshot = snapshot;
		this.pagesLeft = pages;
		this.head = new Uint8Array(0);
	}
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Read, verify and decode a chunked snapshot piece by piece.
 *
 * Chunks are requested in index order, one at a time, and each is checked
 * against its length and SHA-256 before a byte of it is decompressed. The
 * manifest's root over the chunk hashes is checked before the first read; a
 * manifest without one (written by `splitSnapshotChunks()` or an older build)
 * has its whole-container SHA-256 checked at the end instead. Resolves only
 * after every check passed, so a damaged snapshot never reaches a machine.
 *
 * On top of the returned guest image this holds one chunk plus the
 * decompressor's queues. Most callers want `WebMachine.restoreFromChunks()`.
 */
export async function readSnapshotChunks(
	manifestValue: unknown,
	read: SnapshotChunkReader,
	options: SnapshotStreamOptions = {},
): Promise<KernelSnapshot> {
	const manifest = validateSnapshotChunkManifest(manifestValue);
	requireCompressionStreams();
	throwIfAborted(options.signal);
	if (manifest.chunkRootSha256 !== undefined) {
		const root = await snapshotChunkRoot(manifest);
		if (root !== manifest.chunkRootSha256) {
			throw new Error(
				`snapshot: the chunk manifest failed its own SHA-256 check (expected ${manifest.chunkRootSha256}, got ${root})`,
			);
		}
	}
	const whole = manifest.chunkRootSha256 === undefined ? new Sha256() : undefined;

	const first = await readVerifiedChunk(manifest, read, 0);
	whole?.update(first);
	const info = compressedSnapshotInfo(first);
	if (!info) throw new Error("snapshot: the stored chunks are not a compressed snapshot container");
	if (manifest.rawBytes !== undefined && manifest.rawBytes !== info.rawBytes) {
		throw new Error(
			`snapshot: manifest says the container holds ${manifest.rawBytes} raw bytes but its header says ${info.rawBytes}`,
		);
	}

	const raw = new RawSnapshotReader(info.rawBytes);
	let containerBytes = first.byteLength;
	let chunksRead = 1;
	const report = (): void =>
		options.onProgress?.({
			phase: "restore",
			rawBytes: raw.received,
			totalRawBytes: info.rawBytes,
			containerBytes,
			chunks: chunksRead,
		});
	const breathe = makeYielder();
	// Failures of this SDK's own checks keep their message; what is left comes
	// from the decompressor.
	let own: { error: unknown } | undefined;
	const mine = <T>(error: T): T => {
		own ??= { error };
		return error;
	};

	try {
		await pump(
			gunzipPair(),
			async (write) => {
				let chunk: Uint8Array | undefined = first.subarray(SNAPSHOT_COMPRESSED_HEADER_BYTES);
				for (let index = 0; ; ) {
					for (let offset = 0; offset < chunk.byteLength; offset += GUNZIP_WRITE_BYTES) {
						if (options.signal?.aborted) throw mine(options.signal.reason ?? new Error("snapshot: aborted"));
						await write(chunk.subarray(offset, offset + GUNZIP_WRITE_BYTES));
						const turn = breathe();
						if (turn) {
							report();
							await turn;
						}
					}
					if (++index >= manifest.chunks) return;
					// Release this chunk before asking for the next.
					chunk = undefined;
					try {
						chunk = await readVerifiedChunk(manifest, read, index);
					} catch (error) {
						throw mine(error);
					}
					whole?.update(chunk);
					containerBytes += chunk.byteLength;
					chunksRead++;
					report();
				}
			},
			(bytes) => {
				try {
					raw.push(bytes);
				} catch (error) {
					throw mine(error);
				}
			},
		);
	} catch (error) {
		if (own) throw own.error;
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`snapshot: compressed snapshot is corrupt or truncated (gzip: ${reason || "decompression failed"})`);
	}
	if (whole) {
		const digest = whole.digestHex();
		if (digest !== manifest.sha256) {
			throw new Error(`snapshot: container failed its SHA-256 check (expected ${manifest.sha256}, got ${digest})`);
		}
	}
	const snapshot = raw.finish();
	report();
	return snapshot;
}

async function readVerifiedChunk(
	manifest: SnapshotChunkManifest,
	read: SnapshotChunkReader,
	index: number,
): Promise<Uint8Array> {
	const value = await read(index);
	if (value === undefined || value === null) {
		throw new Error(`snapshot: chunk ${index} is missing (the manifest has ${manifest.chunks} chunks)`);
	}
	const bytes = bytesOf(value);
	if (!bytes) throw new Error(`snapshot: chunk ${index} is not a byte array`);
	const expected = snapshotChunkLength(manifest, index);
	if (bytes.byteLength !== expected) {
		throw new Error(`snapshot: chunk ${index} is ${bytes.byteLength} bytes but the manifest says ${expected}`);
	}
	const digest = await sha256Hex(bytes);
	if (digest !== manifest.chunkSha256[index]) {
		throw new Error(
			`snapshot: chunk ${index} failed its SHA-256 check (expected ${manifest.chunkSha256[index]}, got ${digest})`,
		);
	}
	return bytes;
}

/**
 * Give a guest image back at once instead of at some later garbage collection.
 * Only for an image nothing else can reach: its buffer is detached. Shared
 * memory (a guest of 2 GiB or more) and engines without
 * `ArrayBuffer.prototype.transfer` are left to the collector.
 */
export function releaseSnapshotMemory(snapshot: KernelSnapshot): void {
	const { buffer } = snapshot.memory;
	snapshot.memory = new Uint8Array(0);
	const detachable = buffer as { transfer?: (length?: number) => ArrayBuffer };
	// A detached buffer (handed to a worker) has length 0 and cannot be transferred again.
	if (buffer instanceof ArrayBuffer && buffer.byteLength > 0 && typeof detachable.transfer === "function") {
		detachable.transfer(0);
	}
}
