/**
 * Compressed snapshot container.
 *
 * `WebMachine.snapshotBytes()` returns Unkernel's compact raw encoding
 * (`KWSNAP1\n`, zero 64 KiB pages omitted). This module wraps that encoding
 * in a self-describing gzip container so storage can keep far fewer bytes
 * without giving up the raw format for callers that already have it.
 *
 * Layout (little-endian):
 *
 * ```
 * offset  size  content
 * 0       8     magic "KWZIP01\n"
 * 8       1     container version (1)
 * 9       1     codec (1 = gzip)
 * 10      4     raw snapshot length in bytes (u32)
 * 14      ..    gzip stream of the raw snapshot bytes
 * ```
 *
 * The magic differs from the raw `KWSNAP` prefix at byte 2, so the two
 * formats cannot be confused by a byte-prefix check. The helpers here work on
 * complete buffers: decompression needs the whole container and allocates the
 * whole raw snapshot. `snapshot-stream.ts` reads and writes the same container
 * without either. Compression is CPU-bound and runs on the calling thread through `CompressionStream`, which
 * exists in browsers and Node; no `node:zlib` dependency is used.
 */

/** Text magic of the compressed container. Exactly 8 bytes. */
export const SNAPSHOT_COMPRESSED_MAGIC = "KWZIP01\n";
export const SNAPSHOT_COMPRESSED_VERSION = 1;
export const SNAPSHOT_COMPRESSED_CODEC_GZIP = 1;
/** Magic + version + codec + raw length. */
export const SNAPSHOT_COMPRESSED_HEADER_BYTES = 14;

/** The raw `encodeSnapshot()` form these helpers wrap. */
const RAW_SNAPSHOT_PREFIX = "KWSNAP";
const encoder = new TextEncoder();
const magicBytes = encoder.encode(SNAPSHOT_COMPRESSED_MAGIC);
const rawPrefixBytes = encoder.encode(RAW_SNAPSHOT_PREFIX);

export interface CompressedSnapshotInfo {
	version: number;
	codec: "gzip";
	/** Size of the raw snapshot this container decompresses to. */
	rawBytes: number;
	/** Size of the container, header included. */
	compressedBytes: number;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
	if (bytes.byteLength < prefix.byteLength) return false;
	for (let i = 0; i < prefix.byteLength; i++) {
		if (bytes[i] !== prefix[i]) return false;
	}
	return true;
}

/** True when `bytes` is a gzip snapshot container made by this SDK. */
export function isCompressedSnapshotBytes(bytes: Uint8Array): boolean {
	return startsWith(bytes, magicBytes);
}

/** True when `bytes` looks like Unkernel's raw encoded snapshot. */
function isRawSnapshotBytes(bytes: Uint8Array): boolean {
	return startsWith(bytes, rawPrefixBytes);
}

/**
 * Read and validate a compressed container's header. Returns undefined when
 * `bytes` is not compressed (the raw or another format), and throws when it
 * carries the magic but the header is truncated or unsupported.
 */
export function compressedSnapshotInfo(bytes: Uint8Array): CompressedSnapshotInfo | undefined {
	if (!isCompressedSnapshotBytes(bytes)) return undefined;
	const rawBytes = readHeader(bytes);
	return {
		version: SNAPSHOT_COMPRESSED_VERSION,
		codec: "gzip",
		rawBytes,
		compressedBytes: bytes.byteLength,
	};
}

function readHeader(bytes: Uint8Array): number {
	if (bytes.byteLength < SNAPSHOT_COMPRESSED_HEADER_BYTES) {
		throw new Error(
			`snapshot: compressed snapshot is truncated (${bytes.byteLength} bytes; the header alone is ${SNAPSHOT_COMPRESSED_HEADER_BYTES})`,
		);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = bytes[magicBytes.byteLength];
	const codec = bytes[magicBytes.byteLength + 1];
	if (version !== SNAPSHOT_COMPRESSED_VERSION) {
		throw new Error(
			`snapshot: unsupported compressed snapshot version ${String(version)} (this SDK reads version ${SNAPSHOT_COMPRESSED_VERSION})`,
		);
	}
	if (codec !== SNAPSHOT_COMPRESSED_CODEC_GZIP) {
		throw new Error(
			`snapshot: unsupported snapshot codec ${String(codec)} (this SDK reads gzip, codec ${SNAPSHOT_COMPRESSED_CODEC_GZIP})`,
		);
	}
	const rawBytes = view.getUint32(magicBytes.byteLength + 2, true);
	if (rawBytes === 0) throw new Error("snapshot: compressed snapshot header says the raw snapshot is empty");
	return rawBytes;
}

/** The container header for a raw snapshot of `rawBytes` bytes. */
export function compressedSnapshotHeader(rawBytes: number): Uint8Array {
	if (rawBytes > 0xffff_ffff) {
		throw new Error(`snapshot: raw snapshot is too large for the compressed container (${rawBytes} bytes)`);
	}
	const out = new Uint8Array(SNAPSHOT_COMPRESSED_HEADER_BYTES);
	out.set(magicBytes, 0);
	out[magicBytes.byteLength] = SNAPSHOT_COMPRESSED_VERSION;
	out[magicBytes.byteLength + 1] = SNAPSHOT_COMPRESSED_CODEC_GZIP;
	new DataView(out.buffer).setUint32(magicBytes.byteLength + 2, rawBytes, true);
	return out;
}

export function requireCompressionStreams(): void {
	if (typeof CompressionStream !== "function" || typeof DecompressionStream !== "function") {
		throw new Error(
			"snapshot: compressed snapshots need CompressionStream and DecompressionStream (gzip); this runtime has neither",
		);
	}
}

/** A one-chunk readable stream, avoiding a Blob copy of a large snapshot. */
function byteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

/**
 * `lib.dom` types `CompressionStream`/`DecompressionStream` writables as
 * `BufferSource` while their readable side is `Uint8Array`; piping a
 * `Uint8Array` stream is the runtime contract in browsers and Node, so narrow
 * the pair once instead of spreading casts through the callers.
 */
export function gzipPair(): ReadableWritablePair<Uint8Array, Uint8Array> {
	return new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
}

export function gunzipPair(): ReadableWritablePair<Uint8Array, Uint8Array> {
	return new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
}

async function gzip(raw: Uint8Array): Promise<Uint8Array> {
	try {
		const stream = byteStream(raw).pipeThrough(gzipPair());
		return new Uint8Array(await new Response(stream).arrayBuffer());
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`snapshot: gzip compression failed: ${reason}`);
	}
}

async function gunzip(payload: Uint8Array, expectedRawBytes: number): Promise<Uint8Array> {
	try {
		// The payload is a subarray; enqueue it as-is and let the stream read
		// its byteOffset/byteLength rather than copying it into a Blob. Read in
		// chunks so a container that claims a small raw length cannot expand
		// into an arbitrarily large allocation before the header is checked.
		const reader = byteStream(payload).pipeThrough(gunzipPair()).getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > expectedRawBytes) {
				await reader.cancel().catch(() => undefined);
				throw new Error(
					`snapshot: compressed snapshot expands past the ${expectedRawBytes} bytes its header declares (truncated or corrupt)`,
				);
			}
			chunks.push(value);
		}
		const raw = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			raw.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return raw;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("snapshot:")) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(
			`snapshot: compressed snapshot is corrupt or truncated (gzip: ${reason || "decompression failed"})`,
		);
	}
}

/**
 * Compress an encoded snapshot (`snapshotBytes()`) into the `KWZIP01` gzip
 * container. Throws for anything that is not a raw encoded snapshot: this
 * helper is not a general-purpose compressor, and a raw buffer must never be
 * stored under the compressed magic.
 */
export async function compressSnapshotBytes(raw: Uint8Array): Promise<Uint8Array> {
	if (isCompressedSnapshotBytes(raw)) {
		throw new Error("snapshot: bytes are already a compressed snapshot container; do not compress them twice");
	}
	if (!isRawSnapshotBytes(raw)) {
		throw new Error(
			"snapshot: not an encoded snapshot (the raw KWSNAP magic is missing); take one with WebMachine.snapshotBytes()",
		);
	}
	const header = compressedSnapshotHeader(raw.byteLength);
	requireCompressionStreams();
	const payload = await gzip(raw);
	const out = new Uint8Array(SNAPSHOT_COMPRESSED_HEADER_BYTES + payload.byteLength);
	out.set(header, 0);
	out.set(payload, SNAPSHOT_COMPRESSED_HEADER_BYTES);
	return out;
}

/**
 * Decompress a `KWZIP01` container back to the exact raw snapshot bytes.
 *
 * Strict by contract: raw snapshot bytes are rejected with a message naming
 * the right helper, because silently accepting them here would hide which
 * format was stored. Use `decodeSnapshotBytes()` to accept both.
 */
export async function decompressSnapshotBytes(bytes: Uint8Array): Promise<Uint8Array> {
	if (isRawSnapshotBytes(bytes)) {
		throw new Error(
			"snapshot: these are raw snapshot bytes, not a compressed container; use WebMachine.restoreBytes() (or snapshot()) for raw snapshots",
		);
	}
	if (!isCompressedSnapshotBytes(bytes)) {
		throw new Error(
			`snapshot: not a compressed snapshot (expected magic ${JSON.stringify(SNAPSHOT_COMPRESSED_MAGIC)})`,
		);
	}
	const rawBytes = readHeader(bytes);
	requireCompressionStreams();
	const raw = await gunzip(bytes.subarray(SNAPSHOT_COMPRESSED_HEADER_BYTES), rawBytes);
	if (raw.byteLength !== rawBytes) {
		throw new Error(
			`snapshot: decompressed ${raw.byteLength} bytes but the compressed header says ${rawBytes} (truncated or corrupt)`,
		);
	}
	if (!isRawSnapshotBytes(raw)) {
		throw new Error("snapshot: the compressed container did not decompress to an encoded snapshot");
	}
	return raw;
}

/**
 * Return the raw encoded snapshot bytes of either format: a `KWZIP01`
 * container is decompressed, and raw bytes are returned unchanged. This is
 * how `WebMachine.restoreBytes()` stays compatible with snapshots stored
 * before compression existed.
 */
export async function decodeSnapshotBytes(bytes: Uint8Array): Promise<Uint8Array> {
	if (isCompressedSnapshotBytes(bytes)) return decompressSnapshotBytes(bytes);
	if (isRawSnapshotBytes(bytes)) return bytes;
	throw new Error(
		`snapshot: not a WebMachine snapshot (expected a raw ${RAW_SNAPSHOT_PREFIX} or compressed ${SNAPSHOT_COMPRESSED_MAGIC.trim()} header)`,
	);
}
