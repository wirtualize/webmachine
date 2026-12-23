import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { decodeSnapshot, encodeSnapshot, type KernelSnapshot } from "unkernel";

import {
	WebMachine,
	compressSnapshotBytes,
	decompressSnapshotBytes,
	joinSnapshotChunks,
	readSnapshotChunks,
	splitSnapshotChunks,
	writeSnapshotChunks,
	type SnapshotChunkManifest,
	type SnapshotChunkSink,
	type SnapshotStreamProgress,
} from "../dist/index.js";

const PAGE = 64 * 1024;
const CHUNK = 64 * 1024;

/** Incompressible bytes, so the container spans several chunks. */
function noise(length: number, seed: number): Uint8Array {
	const out = new Uint8Array(length);
	let state = seed >>> 0;
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		out[i] = state >>> 24;
	}
	return out;
}

/** A snapshot with `used` noisy pages spread over `pages`; no kernel involved. */
function synthetic(pages = 64, used = 12): KernelSnapshot {
	const memory = new Uint8Array(pages * PAGE);
	for (let i = 0; i < used; i++) {
		memory.set(noise(PAGE, i + 1), Math.floor((i * pages) / used) * PAGE);
	}
	return {
		version: 1,
		fingerprint: "test kernel ünïcode",
		cpus: 1,
		memory64: false,
		memory,
		freeBytes: 4096,
		monotonicMs: 1234.5678,
		consoleSize: 0,
		input: new TextEncoder().encode("typed ahead"),
		disks: [],
		devices: {},
	};
}

/** Keeps copies, as the sink contract requires. */
class MemorySink implements SnapshotChunkSink {
	chunks: Uint8Array[] = [];
	manifest: SnapshotChunkManifest | undefined;
	aborted: unknown;
	log: string[] = [];
	write(index: number, bytes: Uint8Array): void {
		assert.equal(index, this.chunks.length, "chunks arrive in order");
		this.chunks.push(bytes.slice());
		this.log.push(`write ${index}`);
	}
	commit(manifest: SnapshotChunkManifest): void {
		this.manifest = manifest;
		this.log.push("commit");
	}
	abort(reason: unknown): void {
		this.aborted = reason;
		this.log.push("abort");
	}
}

async function stored(snapshot = synthetic()): Promise<{ manifest: SnapshotChunkManifest; chunks: Uint8Array[] }> {
	const sink = new MemorySink();
	const manifest = await writeSnapshotChunks(snapshot, sink, { chunkBytes: CHUNK });
	return { manifest, chunks: sink.chunks };
}

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

test("a streamed save produces the existing container and manifest formats", async () => {
	const snapshot = synthetic();
	const sink = new MemorySink();
	const progress: SnapshotStreamProgress[] = [];
	const manifest = await writeSnapshotChunks(snapshot, sink, {
		chunkBytes: CHUNK,
		createdAt: "2026-12-23T00:00:00.000Z",
		onProgress: (entry) => progress.push(entry),
	});

	assert.ok(manifest.chunks > 3);
	assert.equal(sink.manifest, manifest);
	assert.deepEqual(sink.log, [...sink.chunks.map((_, i) => `write ${i}`), "commit"], "the manifest is last");
	// Unkernel's own encoder is the reference for the raw bytes. If an update
	// changes its format, this fails instead of storing something else.
	const reference = encodeSnapshot(snapshot);
	assert.equal(manifest.rawBytes, reference.byteLength);
	// The buffered join and decompression read what the stream wrote.
	const container = await joinSnapshotChunks(manifest, sink.chunks);
	assert.ok(same(await decompressSnapshotBytes(container), reference));
	assert.equal(manifest.sha256, createHash("sha256").update(container).digest("hex"));
	assert.equal(manifest.containerBytes, container.byteLength);
	// A short last chunk must not carry the reused buffer into a structured clone.
	const last = sink.chunks.at(-1)!;
	assert.equal(last.byteLength, container.byteLength % CHUNK || CHUNK);

	assert.equal(progress.at(-1)?.chunks, manifest.chunks);
	assert.equal(progress.at(-1)?.rawBytes, manifest.rawBytes);
	assert.equal(progress.at(-1)?.totalRawBytes, manifest.rawBytes);
});

test("the last chunk owns its buffer", async () => {
	const buffers: number[] = [];
	const manifest = await writeSnapshotChunks(
		synthetic(),
		{ write: (_, bytes) => void buffers.push(bytes.buffer.byteLength), commit: () => undefined },
		{ chunkBytes: CHUNK },
	);
	const tail = manifest.containerBytes % CHUNK;
	assert.ok(tail > 0);
	assert.equal(buffers.at(-1), tail);
	assert.ok(buffers.slice(0, -1).every((bytes) => bytes === CHUNK));
});

test("a streamed restore reproduces the snapshot, from streamed and from split chunks", async () => {
	const snapshot = synthetic();
	const reference = encodeSnapshot(snapshot);
	const streamed = await stored(snapshot);
	const decoded = await readSnapshotChunks(streamed.manifest, (index) => streamed.chunks[index]);
	assert.ok(same(encodeSnapshot(decoded), reference));
	assert.ok(same(decoded.memory, snapshot.memory));
	assert.equal(decoded.fingerprint, snapshot.fingerprint);
	assert.ok(same(decoded.input, snapshot.input));

	// A manifest from the buffered path has no root; its whole hash is checked.
	const split = await splitSnapshotChunks(await compressSnapshotBytes(reference), { chunkBytes: CHUNK });
	assert.equal(split.manifest.chunkRootSha256, undefined);
	const old = await readSnapshotChunks(split.manifest, async (index) => split.chunks[index]);
	assert.ok(same(encodeSnapshot(old), reference));
	await assert.rejects(
		() => readSnapshotChunks({ ...split.manifest, sha256: "0".repeat(64) }, (index) => split.chunks[index]),
		/container failed its SHA-256 check/,
	);
});

test("damaged chunk sets are refused by index", async () => {
	const { manifest, chunks } = await stored();
	const reads: number[] = [];
	const from = (set: Array<Uint8Array | undefined>) => (index: number) => {
		reads.push(index);
		return set[index];
	};
	const edit = (change: (set: Array<Uint8Array | undefined>) => void) => {
		const set: Array<Uint8Array | undefined> = [...chunks];
		change(set);
		return from(set);
	};

	await assert.rejects(() => readSnapshotChunks(manifest, edit((s) => (s[2] = undefined))), /chunk 2 is missing/);
	assert.deepEqual(reads, [0, 1, 2], "nothing after the missing chunk is read");
	await assert.rejects(
		() => readSnapshotChunks(manifest, edit((s) => ([s[1], s[2]] = [s[2], s[1]]))),
		/chunk 1 failed its SHA-256 check/,
	);
	await assert.rejects(
		() =>
			readSnapshotChunks(
				manifest,
				edit((s) => {
					s[1] = s[1]!.slice();
					s[1][100]! ^= 1;
				}),
			),
		/chunk 1 failed its SHA-256 check/,
	);
	await assert.rejects(
		() => readSnapshotChunks(manifest, edit((s) => (s[1] = s[1]!.subarray(1)))),
		/chunk 1 is \d+ bytes but the manifest says/,
	);
	const last = manifest.chunks - 1;
	await assert.rejects(
		() => readSnapshotChunks(manifest, edit((s) => (s[last] = s[last]!.subarray(0, 5)))),
		new RegExp(`chunk ${last} is 5 bytes`),
	);

	// The manifest itself: swapped hashes are caught before any chunk is read.
	reads.length = 0;
	const swapped = structuredClone(manifest);
	[swapped.chunkSha256[1], swapped.chunkSha256[2]] = [swapped.chunkSha256[2]!, swapped.chunkSha256[1]!];
	await assert.rejects(() => readSnapshotChunks(swapped, from(chunks)), /manifest failed its own SHA-256 check/);
	assert.deepEqual(reads, []);
	// Dropping the root does not weaken it: the whole-container hash takes over.
	const { chunkRootSha256: _, ...rootless } = manifest;
	await assert.rejects(
		() => readSnapshotChunks({ ...rootless, sha256: "0".repeat(64) }, from(chunks)),
		/container failed its SHA-256 check/,
	);
});

test("chunks that verify but hold a damaged snapshot are refused", async () => {
	// Hashes only prove the bytes are the ones stored. The decoder still checks
	// the encoding, because it writes pages at offsets the data names.
	const reference = encodeSnapshot(synthetic());
	const read = async (raw: Uint8Array) => {
		const split = await splitSnapshotChunks(await compressSnapshotBytes(raw), { chunkBytes: CHUNK });
		return readSnapshotChunks(split.manifest, (index) => split.chunks[index]);
	};
	const firstRecord = reference.byteLength - 12 * (PAGE + 4);
	const outside = reference.slice();
	new DataView(outside.buffer).setUint32(firstRecord, 64, true);
	await assert.rejects(() => read(outside), /page 64 is out of order or outside/);
	const repeated = reference.slice();
	new DataView(repeated.buffer).setUint32(firstRecord + PAGE + 4, 0, true);
	await assert.rejects(() => read(repeated), /page 0 is out of order/);
	await assert.rejects(() => read(reference.slice(0, -PAGE)), /does not match its size/);
	const longHeader = reference.slice();
	new DataView(longHeader.buffer).setUint32(8, 0xffff_fff0, true);
	await assert.rejects(() => read(longHeader), /header claims/);
});

test("a failed, refused or aborted save never commits and always cleans up", async () => {
	const failing = new MemorySink();
	const write = failing.write.bind(failing);
	failing.write = (index, bytes) => {
		if (index === 2) throw new Error("quota exceeded");
		write(index, bytes);
	};
	await assert.rejects(() => writeSnapshotChunks(synthetic(), failing, { chunkBytes: CHUNK }), /^Error: quota exceeded$/);
	assert.deepEqual(failing.log, ["write 0", "write 1", "abort"]);

	const uncommitted = new MemorySink();
	uncommitted.commit = () => Promise.reject(new Error("no manifest"));
	await assert.rejects(() => writeSnapshotChunks(synthetic(), uncommitted, { chunkBytes: CHUNK }), /no manifest/);
	assert.equal(uncommitted.log.at(-1), "abort");

	const controller = new AbortController();
	const stopped = new MemorySink();
	const next = stopped.write.bind(stopped);
	stopped.write = (index, bytes) => {
		next(index, bytes);
		if (index === 1) controller.abort(new Error("tab is closing"));
	};
	await assert.rejects(
		() => writeSnapshotChunks(synthetic(), stopped, { chunkBytes: CHUNK, signal: controller.signal }),
		/tab is closing/,
	);
	assert.equal(stopped.log.includes("commit"), false);
	assert.equal(stopped.log.at(-1), "abort");
});

test("neither direction buffers the snapshot", async () => {
	// The point of the change: while a slow sink holds the first chunk, the
	// encoder must not run ahead, and a restore must not read ahead.
	const snapshot = synthetic(256, 100);
	let seen: SnapshotStreamProgress | undefined;
	const lead: number[] = [];
	const chunks: Uint8Array[] = [];
	let taken = 0;
	const manifest = await writeSnapshotChunks(
		snapshot,
		{
			async write(_, bytes) {
				await new Promise((resolve) => setTimeout(resolve, 5));
				chunks.push(bytes.slice());
				taken += bytes.byteLength;
			},
			commit: () => undefined,
		},
		{
			chunkBytes: 256 * 1024,
			onProgress: (entry) => {
				seen = entry;
				// Noise does not compress, so raw bytes ahead of stored bytes are
				// what sits in buffers.
				lead.push(entry.rawBytes - taken);
			},
		},
	);
	assert.equal(seen?.rawBytes, manifest.rawBytes);
	const most = Math.max(...lead);
	assert.ok(most < 2 * 1024 * 1024, `encoder ran ${most} bytes ahead of the sink`);

	let outstanding = 0;
	await readSnapshotChunks(manifest, async (index) => {
		assert.equal(outstanding++, 0, "one read at a time");
		await new Promise((resolve) => setTimeout(resolve, 1));
		outstanding--;
		return chunks[index];
	});
});

test("streams a real machine out and back, inline", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: false });
	t.after(() => machine.stop().catch(() => undefined));
	// Process state, not only a file: a shell loop that keeps counting.
	await machine.exec("sh", [
		"-c",
		"echo streamed > /tmp/marker; dd if=/dev/urandom of=/tmp/fill bs=1M count=6 2>/dev/null; sha256sum /tmp/fill > /tmp/sum; " +
			"(i=0; while :; do i=$((i+1)); echo $i > /tmp/count.new; mv /tmp/count.new /tmp/count; sleep 0.05; done) >/dev/null 2>&1 & echo $! > /tmp/pid",
	]);

	// A running save leaves the machine up.
	const live = new MemorySink();
	await machine.snapshotToChunks(live, { chunkBytes: 256 * 1024 });
	assert.equal(machine.state, "running");
	assert.equal((await machine.exec("cat", ["/tmp/marker"])).stdout.trim(), "streamed");

	// A sink that fails while the machine is held for `stop` does not lose it.
	const broken = new MemorySink();
	broken.commit = () => Promise.reject(new Error("disk full"));
	await assert.rejects(() => machine.snapshotToChunks(broken, { stop: true }), /disk full/);
	assert.equal(broken.log.at(-1), "abort");
	assert.equal(machine.state, "running");
	assert.equal((await machine.exec("cat", ["/tmp/marker"])).stdout.trim(), "streamed");

	const sink = new MemorySink();
	const manifest = await machine.snapshotToChunks(sink, { stop: true, chunkBytes: 256 * 1024 });
	await machine.exited;
	assert.equal(machine.state, "stopped");
	assert.ok(manifest.chunks > 20);

	// A damaged set yields an error, never a machine.
	await assert.rejects(
		() => WebMachine.restoreFromChunks(manifest, (i) => (i === 7 ? undefined : sink.chunks[i]), { display: false }),
		/chunk 7 is missing/,
	);

	const restored = await WebMachine.restoreFromChunks(manifest, (i) => sink.chunks[i], { display: false });
	t.after(() => restored.stop().catch(() => undefined));
	assert.equal(restored.state, "running");
	assert.equal((await restored.exec("cat", ["/tmp/marker"])).stdout.trim(), "streamed");
	assert.match((await restored.exec("sha256sum", ["-c", "/tmp/sum"])).stdout, /OK/);
	const counter = async () => Number((await restored.exec("cat", ["/tmp/count"])).stdout);
	const before = await counter();
	assert.ok(before > 0);
	await restored.exec("sleep", ["0.4"]);
	assert.ok((await counter()) > before, "the background process kept running across the restore");
	// The kernel must not pin the snapshot image for the machine's lifetime.
	const options = (restored.kernel as unknown as { kernel: { opts: { restore: KernelSnapshot } } }).kernel.opts;
	assert.equal(options.restore.memory.byteLength, 0);
	await assert.rejects(() => restored.stop().then(() => restored.start()), /restore the snapshot again/);
});

test("restore() leaves the caller's snapshot usable", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: false });
	await machine.exec("sh", ["-c", "echo twice > /tmp/marker"]);
	const snapshot = await machine.snapshot({ stop: true });
	await machine.exited;
	for (let i = 0; i < 2; i++) {
		const restored = await WebMachine.restore(snapshot, { display: false });
		t.after(() => restored.stop().catch(() => undefined));
		assert.equal((await restored.exec("cat", ["/tmp/marker"])).stdout.trim(), "twice");
	}
	assert.ok(same(decodeSnapshot(encodeSnapshot(snapshot)).memory, snapshot.memory));
});

test("streams a worker-mode machine out and back", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: false, worker: true });
	await machine.exec("sh", ["-c", "echo worker > /tmp/marker"]);
	const sink = new MemorySink();
	const manifest = await machine.snapshotToChunks(sink, { stop: true });
	await machine.exited;
	const restored = await WebMachine.restoreFromChunks(manifest, (i) => sink.chunks[i], { display: false, worker: true });
	t.after(() => restored.stop().catch(() => undefined));
	assert.equal((await restored.exec("cat", ["/tmp/marker"])).stdout.trim(), "worker");
});
