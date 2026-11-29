import assert from "node:assert/strict";
import test from "node:test";

import {
	compressSnapshotBytes,
	compressedSnapshotInfo,
	decompressSnapshotBytes,
	isSnapshotChunkManifest,
	joinSnapshotChunks,
	SNAPSHOT_CHUNKS_FORMAT,
	SNAPSHOT_CHUNK_BYTES,
	SNAPSHOT_CHUNK_MAX_BYTES,
	splitSnapshotChunks,
	validateSnapshotChunkManifest,
	type SnapshotChunkManifest,
} from "../dist/index.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Incompressible payload bytes so the gzip container is close to its input. */
function pseudoRandom(length: number, seed = 1): Uint8Array {
	const out = new Uint8Array(length);
	let state = seed >>> 0;
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		out[i] = state >>> 24;
	}
	return out;
}

async function makeContainer(payloadBytes = 300 * 1024): Promise<{ raw: Uint8Array; container: Uint8Array }> {
	const raw = new Uint8Array(9 + payloadBytes);
	raw.set(encoder.encode("KWSNAP1\n"));
	raw.set(pseudoRandom(payloadBytes), 9);
	return { raw, container: await compressSnapshotBytes(raw) };
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function entries(chunks: Uint8Array[], indices?: number[]): Array<{ index: number; bytes: Uint8Array }> {
	const order = indices ?? chunks.map((_, index) => index);
	return order.map((index) => ({ index, bytes: chunks[index]! }));
}

test("splits a compressed snapshot into chunks and joins it byte for byte", async () => {
	const { raw, container } = await makeContainer();
	const split = await splitSnapshotChunks(container, {
		chunkBytes: 64 * 1024,
		createdAt: "2026-11-29T12:00:00.000Z",
	});

	assert.ok(split.manifest.chunks > 1, "a small chunk size must produce multiple chunks");
	assert.equal(split.chunks.length, split.manifest.chunks);
	assert.equal(split.manifest.format, SNAPSHOT_CHUNKS_FORMAT);
	assert.equal(split.manifest.containerBytes, container.byteLength);
	assert.equal(split.manifest.chunkBytes, 64 * 1024);
	assert.equal(split.manifest.chunks, Math.ceil(container.byteLength / (64 * 1024)));
	assert.equal(split.manifest.rawBytes, raw.byteLength);
	assert.equal(split.manifest.createdAt, "2026-11-29T12:00:00.000Z");
	assert.match(split.manifest.sha256, /^[0-9a-f]{64}$/);
	assert.equal(split.manifest.chunkSha256.length, split.manifest.chunks);
	assert.equal(decoder.decode(split.chunks[0]!.subarray(0, 8)), "KWZIP01\n");

	// Every chunk but the last is full size and the pieces concatenate to the
	// exact input container.
	for (const [index, chunk] of split.chunks.entries()) {
		const expected =
			index === split.manifest.chunks - 1
				? container.byteLength - 64 * 1024 * (split.manifest.chunks - 1)
				: 64 * 1024;
		assert.equal(chunk.byteLength, expected, `chunk ${index} length`);
	}
	const joined = new Uint8Array(container.byteLength);
	let offset = 0;
	for (const chunk of split.chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	assert.equal(Buffer.compare(Buffer.from(joined), Buffer.from(container)), 0);

	// Manifest is serialisable, re-validates, and joins in order.
	const parsed = validateSnapshotChunkManifest(JSON.parse(JSON.stringify(split.manifest)));
	assert.deepEqual(parsed, split.manifest);
	assert.equal(isSnapshotChunkManifest(split.manifest), true);

	const rejoined = await joinSnapshotChunks(parsed, entries(split.chunks));
	assert.equal(Buffer.compare(Buffer.from(rejoined), Buffer.from(container)), 0);
	const decoded = await decompressSnapshotBytes(rejoined);
	assert.equal(Buffer.compare(Buffer.from(decoded), Buffer.from(raw)), 0);

	// A Map is accepted as well (the durable store reads by index).
	const map = new Map(split.chunks.map((chunk, index) => [index, chunk]));
	assert.equal(Buffer.compare(Buffer.from(await joinSnapshotChunks(split.manifest, map)), Buffer.from(container)), 0);
	// And the plain array a split returns (implicit 0..n-1 indices).
	assert.equal(Buffer.compare(Buffer.from(await joinSnapshotChunks(split.manifest, split.chunks)), Buffer.from(container)), 0);

	// One chunk is a valid split, and the default chunk size is 4 MiB.
	const single = await splitSnapshotChunks(container);
	assert.equal(single.manifest.chunks, 1);
	assert.equal(single.manifest.chunkBytes, SNAPSHOT_CHUNK_BYTES);
	assert.equal(Buffer.compare(Buffer.from(await joinSnapshotChunks(single.manifest, entries(single.chunks))), Buffer.from(container)), 0);
});

test("rejects corrupt, missing, reordered, duplicate, extra and mis-sized chunks by index", async () => {
	const { container } = await makeContainer(200 * 1024);
	const { manifest, chunks } = await splitSnapshotChunks(container, { chunkBytes: 32 * 1024 });
	assert.ok(manifest.chunks >= 5, "need enough chunks to corrupt the middle");

	const corrupt = chunks.map((chunk) => chunk.slice());
	const damaged = corrupt[2]!;
	damaged[Math.floor(damaged.byteLength / 2)] = (damaged[Math.floor(damaged.byteLength / 2)] ?? 0) ^ 0xff;
	await assert.rejects(() => joinSnapshotChunks(manifest, entries(corrupt)), /chunk 2 failed its SHA-256 check/);

	const missing = chunks.map((_, index) => index).filter((index) => index !== 1);
	await assert.rejects(() => joinSnapshotChunks(manifest, entries(chunks, missing)), /chunk 1 is missing or out of order/);

	const truncated = chunks.slice(0, -1);
	await assert.rejects(
		() => joinSnapshotChunks(manifest, entries(truncated)),
		/chunk \d+ is missing \(the manifest has/,
	);

	const order = chunks.map((_, index) => index);
	[order[1], order[2]] = [order[2]!, order[1]!];
	await assert.rejects(() => joinSnapshotChunks(manifest, entries(chunks, order)), /chunk 1 is missing or out of order/);

	const duplicate = [0, 1, 1, 2, ...chunks.map((_, index) => index).slice(3)];
	await assert.rejects(() => joinSnapshotChunks(manifest, entries(chunks, duplicate)), /chunk 1 is duplicated or out of order/);

	await assert.rejects(
		() => joinSnapshotChunks(manifest, [...entries(chunks), { index: manifest.chunks, bytes: chunks[0]! }]),
		/unexpected extra chunk/,
	);

	const short = chunks.map((chunk) => chunk.slice());
	short[1] = short[1]!.subarray(0, short[1]!.byteLength - 1);
	await assert.rejects(() => joinSnapshotChunks(manifest, entries(short)), /chunk 1 is \d+ bytes but the manifest says/);

	// A chunk hash that does not belong to this split is caught even when the
	// chunk bytes themselves are the original ones.
	const wrongHash = clone(manifest);
	wrongHash.chunkSha256[3] = "0".repeat(64);
	await assert.rejects(() => joinSnapshotChunks(wrongHash, entries(chunks)), /chunk 3 failed its SHA-256 check/);

	// A manifest that claims the wrong whole-container digest is refused at the
	// end, after all per-chunk checks passed.
	const wrongWhole = clone(manifest);
	wrongWhole.sha256 = "0".repeat(64);
	await assert.rejects(() => joinSnapshotChunks(wrongWhole, entries(chunks)), /joined container failed its SHA-256 check/);

	// A raw-length mismatch between manifest and container header is refused.
	const wrongRaw = clone(manifest);
	wrongRaw.rawBytes = (manifest.rawBytes ?? 1) + 1;
	await assert.rejects(() => joinSnapshotChunks(wrongRaw, entries(chunks)), /manifest says the container holds .* header says/);
});

test("validates the manifest shape and limits before reading chunks", async () => {
	const { container } = await makeContainer(64 * 1024);
	const { manifest } = await splitSnapshotChunks(container, { chunkBytes: 16 * 1024 });
	const bad: Array<[string, (value: SnapshotChunkManifest) => void, RegExp]> = [
		["format", (value) => ((value as unknown as Record<string, unknown>).format = "wmsnap-chunks/2"), /format must be/],
		["containerBytes zero", (value) => (value.containerBytes = 0), /containerBytes must be a positive integer/],
		["containerBytes too large", (value) => (value.containerBytes = 0x1_0000_0000), /containerBytes must be at most/],
		["chunkBytes zero", (value) => (value.chunkBytes = 0), /chunkBytes must be a positive integer/],
		["chunkBytes too small", (value) => (value.chunkBytes = 1024), /chunkBytes must be at least/],
		["chunkBytes too large", (value) => (value.chunkBytes = SNAPSHOT_CHUNK_MAX_BYTES + 1), /chunkBytes must be at most/],
		["chunks zero", (value) => (value.chunks = 0), /chunks must be a positive integer/],
		["chunks mismatch", (value) => (value.chunks = value.chunks + 1), /chunks must be \d+ for/],
		["sha256 short", (value) => (value.sha256 = "abc"), /sha256 must be a lowercase hex/],
		["sha256 uppercase", (value) => (value.sha256 = value.sha256.toUpperCase()), /sha256 must be a lowercase hex/],
		["chunkSha256 missing", (value) => delete (value as unknown as Record<string, unknown>).chunkSha256, /chunkSha256 must be an array/],
		["chunkSha256 short", (value) => value.chunkSha256.pop(), /chunkSha256 must have one hash per chunk/],
		["chunk hash bad", (value) => (value.chunkSha256[0] = "nope"), /chunkSha256\[0\] must be a lowercase hex/],
		["rawBytes zero", (value) => (value.rawBytes = 0), /rawBytes must be a positive integer/],
		["createdAt bad", (value) => (value.createdAt = "yesterday"), /createdAt must be an ISO timestamp/],
	];
	for (const [name, mutate, pattern] of bad) {
		const value = clone(manifest);
		mutate(value);
		assert.throws(() => validateSnapshotChunkManifest(value), pattern, name);
		assert.equal(isSnapshotChunkManifest(value), false, name);
		await assert.rejects(() => joinSnapshotChunks(value, []), pattern, name);
	}
	assert.throws(() => validateSnapshotChunkManifest(null), /must be an object/);
	assert.throws(() => validateSnapshotChunkManifest([]), /must be an object/);
	assert.throws(() => validateSnapshotChunkManifest("manifest"), /must be an object/);
});

test("refuses raw and foreign input; the whole-container API is unchanged", async () => {
	const { raw, container } = await makeContainer(64 * 1024);

	await assert.rejects(() => splitSnapshotChunks(raw), /raw snapshot bytes must be compressed first/);
	await assert.rejects(() => splitSnapshotChunks(new Uint8Array([1, 2, 3])), /not a compressed snapshot container/);
	await assert.rejects(
		() => splitSnapshotChunks(container.subarray(0, 10)),
		/truncated/i,
	);
	await assert.rejects(
		() => splitSnapshotChunks(container, { chunkBytes: 1024 }),
		/chunkBytes must be an integer of at least/,
	);
	await assert.rejects(
		() => splitSnapshotChunks(container, { chunkBytes: SNAPSHOT_CHUNK_MAX_BYTES + 1 }),
		/chunkBytes must be at most/,
	);
	await assert.rejects(
		() => splitSnapshotChunks(container, { chunkBytes: 16 * 1024 + 0.5 }),
		/chunkBytes must be an integer/,
	);
	await assert.rejects(
		() => splitSnapshotChunks(container, { createdAt: "nope" }),
		/createdAt must be an ISO timestamp/,
	);

	// Splitting does not mutate or replace the container, and the existing
	// compressed/decompress helpers keep working on it and on a join.
	const before = container.slice();
	const { manifest, chunks } = await splitSnapshotChunks(container, { chunkBytes: 16 * 1024 });
	assert.equal(Buffer.compare(Buffer.from(container), Buffer.from(before)), 0);
	assert.equal(compressedSnapshotInfo(container)?.rawBytes, raw.byteLength);
	assert.equal(Buffer.compare(Buffer.from(await decompressSnapshotBytes(container)), Buffer.from(raw)), 0);

	const joined = await joinSnapshotChunks(manifest, entries(chunks));
	assert.equal(Buffer.compare(Buffer.from(joined), Buffer.from(container)), 0);
	assert.equal(compressedSnapshotInfo(joined)?.rawBytes, raw.byteLength);
	assert.equal(Buffer.compare(Buffer.from(await decompressSnapshotBytes(joined)), Buffer.from(raw)), 0);
});
