import assert from "node:assert/strict";
import test from "node:test";

import {
	WebMachine,
	compressSnapshotBytes,
	compressedSnapshotInfo,
	decodeSnapshotBytes,
	decompressSnapshotBytes,
	isCompressedSnapshotBytes,
	SNAPSHOT_COMPRESSED_HEADER_BYTES,
	SNAPSHOT_COMPRESSED_MAGIC,
} from "../dist/index.js";

const MAGIC = new TextEncoder().encode(SNAPSHOT_COMPRESSED_MAGIC);

test("compresses a snapshot, restores it, and rejects damaged containers", async (t) => {
	const original = await WebMachine.boot({ memoryMiB: 128, display: false });
	t.after(async () => {
		await original.stop().catch(() => undefined);
	});
	await original.exec("sh", ["-c", "echo compressed-marker > /tmp/wm-compressed"]);
	assert.equal(original.capabilities.snapshotCompression, typeof CompressionStream === "function");

	const rawStart = performance.now();
	const raw = await original.snapshotBytes({ stop: true });
	const rawMs = performance.now() - rawStart;
	await original.exited;

	assert.ok(raw.byteLength > 0);
	assert.equal(new TextDecoder().decode(raw.subarray(0, 8)), "KWSNAP1\n");
	assert.equal(isCompressedSnapshotBytes(raw), false, "raw snapshots must not carry the compressed magic");
	assert.equal(WebMachine.isCompressedSnapshotBytes(raw), false);

	// Compress exactly that raw encoding: byte-for-byte symmetric, and the
	// size comparison is on identical state.
	const compressStart = performance.now();
	const compressedRaw = await compressSnapshotBytes(raw);
	const compressMs = performance.now() - compressStart;
	assert.ok(isCompressedSnapshotBytes(compressedRaw));
	assert.deepEqual(compressedRaw.subarray(0, MAGIC.byteLength), MAGIC);
	const rawInfo = compressedSnapshotInfo(compressedRaw);
	assert.ok(rawInfo);
	assert.equal(rawInfo.codec, "gzip");
	assert.equal(rawInfo.version, 1);
	assert.equal(rawInfo.rawBytes, raw.byteLength);
	assert.equal(rawInfo.compressedBytes, compressedRaw.byteLength);

	const ratio = compressedRaw.byteLength / raw.byteLength;
	assert.ok(
		compressedRaw.byteLength < raw.byteLength * 0.6,
		`compressed snapshot should be smaller than 60% of raw (raw ${raw.byteLength}, compressed ${compressedRaw.byteLength}, ratio ${ratio.toFixed(3)})`,
	);

	const decodeStart = performance.now();
	const decoded = await decompressSnapshotBytes(compressedRaw);
	const decodeMs = performance.now() - decodeStart;
	assert.equal(Buffer.compare(Buffer.from(decoded), Buffer.from(raw)), 0, "decompression must reproduce the raw bytes exactly");

	// Raw bytes still restore through the old path, unchanged.
	const rawRestored = await WebMachine.restoreBytes(raw, { display: false });
	t.after(async () => {
		await rawRestored.stop().catch(() => undefined);
	});
	assert.equal(rawRestored.state, "running");
	assert.equal((await rawRestored.exec("cat", ["/tmp/wm-compressed"])).stdout.trim(), "compressed-marker");

	// The instance API encodes and compresses the same live state, and the
	// strict restore path resumes it.
	const liveStart = performance.now();
	const live = await rawRestored.snapshotCompressedBytes({ stop: true });
	const liveMs = performance.now() - liveStart;
	const liveInfo = compressedSnapshotInfo(live);
	assert.ok(liveInfo);
	assert.ok(isCompressedSnapshotBytes(live));
	const liveRatio = live.byteLength / liveInfo.rawBytes;
	assert.ok(
		live.byteLength < liveInfo.rawBytes * 0.6,
		`live compressed snapshot should be smaller than 60% of raw (raw ${liveInfo.rawBytes}, compressed ${live.byteLength}, ratio ${liveRatio.toFixed(3)})`,
	);

	const restored = await WebMachine.restoreCompressedBytes(live, { display: false });
	t.after(async () => {
		await restored.stop().catch(() => undefined);
	});
	assert.equal(restored.state, "running");
	assert.equal((await restored.exec("cat", ["/tmp/wm-compressed"])).stdout.trim(), "compressed-marker");

	// Truncation: the gzip stream has no trailer.
	await assert.rejects(
		() => WebMachine.restoreCompressedBytes(live.subarray(0, live.byteLength - 8), { display: false }),
		/corrupt or truncated|decompressed/i,
	);
	// A shorter cut inside the header is refused before any decompression.
	await assert.rejects(
		() => WebMachine.restoreCompressedBytes(live.subarray(0, SNAPSHOT_COMPRESSED_HEADER_BYTES - 4), { display: false }),
		/truncated/i,
	);
	// A flipped byte in the deflate body must fail the gzip CRC, not restore.
	const damaged = live.slice();
	const damagedIndex = SNAPSHOT_COMPRESSED_HEADER_BYTES + Math.floor((damaged.byteLength - SNAPSHOT_COMPRESSED_HEADER_BYTES) / 2);
	damaged[damagedIndex] = (damaged[damagedIndex] ?? 0) ^ 0xff;
	await assert.rejects(
		() => WebMachine.restoreCompressedBytes(damaged, { display: false }),
		/corrupt or truncated|decompressed|incorrect data|invalid/i,
	);
	// A header that claims a tiny raw snapshot must not let the gzip stream
	// expand into an arbitrarily large allocation.
	const lying = live.slice();
	new DataView(lying.buffer, lying.byteOffset, lying.byteLength).setUint32(MAGIC.byteLength + 2, 1024, true);
	await assert.rejects(
		() => WebMachine.restoreCompressedBytes(lying, { display: false }),
		/expands past|header says/i,
	);

	console.log(
		`snapshot compression: raw ${raw.byteLength} bytes in ${rawMs.toFixed(1)} ms; compressed ${compressedRaw.byteLength} bytes (${(ratio * 100).toFixed(1)}%) in ${compressMs.toFixed(1)} ms; decode ${decodeMs.toFixed(1)} ms; live snapshotCompressedBytes raw ${liveInfo.rawBytes} -> ${live.byteLength} bytes in ${liveMs.toFixed(1)} ms`,
	);
});

test("compressed and raw snapshot formats are distinguishable", async () => {
	const raw = new TextEncoder().encode("KWSNAP1\nsynthetic payload for the container format test\n");
	assert.equal(isCompressedSnapshotBytes(raw), false);

	const compressed = await compressSnapshotBytes(raw);
	assert.equal(isCompressedSnapshotBytes(compressed), true);
	assert.equal(new TextDecoder().decode(compressed.subarray(0, 8)), SNAPSHOT_COMPRESSED_MAGIC);
	assert.equal(compressedSnapshotInfo(raw), undefined);

	// Symmetric decode; raw bytes pass through the detecting decoder.
	assert.equal(Buffer.compare(Buffer.from(await decompressSnapshotBytes(compressed)), Buffer.from(raw)), 0);
	assert.equal(Buffer.compare(Buffer.from(await decodeSnapshotBytes(raw)), Buffer.from(raw)), 0);
	assert.equal(Buffer.compare(Buffer.from(await decodeSnapshotBytes(compressed)), Buffer.from(raw)), 0);

	// Strict contract: the compressed decoder does not silently accept raw.
	await assert.rejects(() => decompressSnapshotBytes(raw), /raw snapshot bytes, not a compressed container/);
	await assert.rejects(() => WebMachine.restoreCompressedBytes(raw), /raw snapshot bytes, not a compressed container/);
	// And the compressor does not double-compress or wrap non-snapshots.
	await assert.rejects(() => compressSnapshotBytes(compressed), /already a compressed snapshot/);
	await assert.rejects(() => compressSnapshotBytes(new Uint8Array([1, 2, 3])), /not an encoded snapshot/);
	await assert.rejects(() => decodeSnapshotBytes(new Uint8Array([1, 2, 3])), /not a WebMachine snapshot/);

	// Header version and codec are checked before the gzip stream is read.
	const badVersion = compressed.slice();
	badVersion[8] = 2;
	await assert.rejects(() => decompressSnapshotBytes(badVersion), /unsupported compressed snapshot version 2/);
	const badCodec = compressed.slice();
	badCodec[9] = 9;
	await assert.rejects(() => decompressSnapshotBytes(badCodec), /unsupported snapshot codec 9/);
	// A lying raw length is caught after decompression.
	const badLength = compressed.slice();
	new DataView(badLength.buffer).setUint32(10, raw.byteLength + 1, true);
	await assert.rejects(() => decompressSnapshotBytes(badLength), /decompressed .* header says/);
});
