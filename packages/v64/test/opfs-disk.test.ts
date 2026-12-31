import assert from "node:assert/strict";
import test from "node:test";

import { OpfsDisk } from "../dist/index.js";

/**
 * OpfsDisk's snapshot contract, driven through the real built worker
 * (`dist/opfs-worker.js`) over an in-memory fake OPFS directory. This pins the
 * worker's meta.json identity/generation persistence and the write-back
 * reference shape without needing a browser's OPFS.
 */

class FakeSyncHandle {
	private closed = false;
	private readonly file: { data: Uint8Array };
	flushes = 0;

	constructor(file: { data: Uint8Array }) {
		this.file = file;
	}

	private ensureOpen(): void {
		if (this.closed) throw new Error("sync handle is closed");
	}

	getSize(): number {
		this.ensureOpen();
		return this.file.data.byteLength;
	}

	read(buffer: BufferSource, options?: { at?: number }): number {
		this.ensureOpen();
		const at = options?.at ?? 0;
		const target =
			buffer instanceof ArrayBuffer
				? new Uint8Array(buffer)
				: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		const take = Math.max(0, Math.min(target.byteLength, this.file.data.byteLength - at));
		target.set(this.file.data.subarray(at, at + take));
		return take;
	}

	write(buffer: BufferSource, options?: { at?: number }): number {
		this.ensureOpen();
		const at = options?.at ?? 0;
		const source =
			buffer instanceof ArrayBuffer
				? new Uint8Array(buffer)
				: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		const end = at + source.byteLength;
		if (end > this.file.data.byteLength) {
			const grown = new Uint8Array(end);
			grown.set(this.file.data);
			this.file.data = grown;
		}
		this.file.data.set(source, at);
		return source.byteLength;
	}

	flush(): void {
		this.ensureOpen();
		this.flushes++;
	}

	truncate(size: number): void {
		this.ensureOpen();
		const next = new Uint8Array(size);
		next.set(this.file.data.subarray(0, Math.min(size, this.file.data.byteLength)));
		this.file.data = next;
	}

	close(): void {
		this.closed = true;
	}
}

class FakeFileHandle {
	data = new Uint8Array(0);

	async createSyncAccessHandle(): Promise<FakeSyncHandle> {
		return new FakeSyncHandle(this);
	}
}

class FakeDirectoryHandle {
	readonly entries = new Map<string, FakeDirectoryHandle | FakeFileHandle>();

	async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDirectoryHandle> {
		const existing = this.entries.get(name);
		if (existing instanceof FakeDirectoryHandle) return existing;
		if (!options?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
		const created = new FakeDirectoryHandle();
		this.entries.set(name, created);
		return created;
	}

	async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFileHandle> {
		const existing = this.entries.get(name);
		if (existing instanceof FakeFileHandle) return existing;
		if (!options?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
		const created = new FakeFileHandle();
		this.entries.set(name, created);
		return created;
	}
}

interface FakeWorkerScope {
	onmessage: ((event: { data: unknown }) => void) | null;
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const root = new FakeDirectoryHandle();
const workerScope: FakeWorkerScope = {
	onmessage: null,
	postMessage(message) {
		const worker = lastWorker;
		if (worker?.onmessage) worker.onmessage({ data: message });
	},
};
let lastWorker: FakeWorker | null = null;
const workers: FakeWorker[] = [];

class FakeWorker {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onerror: ((event: { message?: string }) => void) | null = null;
	terminated = false;

	constructor(_url: URL, _options?: { type?: string }) {
		lastWorker = this;
		workers.push(this);
	}

	postMessage(message: unknown): void {
		if (this.terminated) throw new Error("worker terminated");
		const handler = workerScope.onmessage;
		if (!handler) throw new Error("opfs worker is not loaded");
		setTimeout(() => handler({ data: message }), 0);
	}

	terminate(): void {
		this.terminated = true;
	}
}

Object.defineProperty(globalThis, "navigator", {
	value: { storage: { getDirectory: async () => root } },
	configurable: true,
});
Object.defineProperty(globalThis, "self", { value: workerScope, configurable: true });
Object.defineProperty(globalThis, "Worker", { value: FakeWorker, configurable: true });
Object.defineProperty(globalThis, "indexedDB", { value: {}, configurable: true });

await import("../dist/opfs-worker.js");

function flush(disk: OpfsDisk): Promise<void> {
	return new Promise((resolve, reject) => {
		disk.flush((error) => (error ? reject(error) : resolve()));
	});
}

function close(disk: OpfsDisk): Promise<void> {
	return new Promise((resolve) => {
		disk.close(() => resolve());
	});
}

async function freshDisk(name: string): Promise<OpfsDisk> {
	const disk = new OpfsDisk(32 * 1024 * 1024, name);
	await disk.load();
	return disk;
}

test("OpfsDisk persists identity/generation in meta.json and speaks v64's reference shape", async () => {
	const disk = await freshDisk("snap");
	const dir = root.entries.get("v64-opfs:snap");
	assert.ok(dir instanceof FakeDirectoryHandle);
	const metaFile = dir.entries.get("meta.json");
	assert.ok(metaFile instanceof FakeFileHandle, "open creates meta.json");
	const meta = JSON.parse(new TextDecoder().decode(metaFile.data)) as { uuid: string; generation: number; size: number };
	assert.equal(meta.generation, 0);
	assert.equal(meta.size, 32 * 1024 * 1024);
	assert.ok(meta.uuid.length > 0);

	const initial = disk.get_state();
	assert.deepEqual(initial.slice(0, 2), ["v86-writeback", 1]);
	assert.equal(initial[3], "0");
	assert.equal(initial[4], 32 * 1024 * 1024);
	const identity = JSON.parse(initial[2]) as { kind: string; name: string; size: number; uuid: string };
	assert.equal(identity.kind, "v64-opfs-disk");
	assert.equal(identity.name, "snap");
	assert.equal(identity.uuid, meta.uuid);

	await disk.set(0, new Uint8Array([1, 2, 3, 4]));
	assert.throws(() => disk.get_state(), /not flushed/);
	await flush(disk);
	const after = disk.get_state();
	assert.equal(after[3], "1");
	assert.deepEqual([...(await disk.get(0, 4))], [1, 2, 3, 4]);
	assert.doesNotThrow(() => disk.check_state(after));
	assert.doesNotThrow(() => disk.set_state(after));
	await close(disk);

	const second = await freshDisk("snap");
	const reloaded = second.get_state();
	assert.equal(reloaded[2], after[2], "the image keeps its identity");
	assert.equal(reloaded[3], "1", "the generation survives a reload");
	assert.doesNotThrow(() => second.check_state(after));

	await second.set(4096, new Uint8Array([9]));
	await flush(second);
	assert.throws(() => second.check_state(after), /generation 1.*written after the snapshot/);
	await close(second);

	const third = await freshDisk("snap");
	assert.equal(third.get_state()[3], "2");
	assert.throws(() => third.check_state(after), /generation 1.*written after the snapshot/);
	await close(third);
});

test("a write surviving a crash without flush already has the newer generation", async () => {
	const disk = await freshDisk("crash");
	const snapshot = disk.get_state();
	assert.equal(snapshot[3], "0");

	// set() writes a segment immediately; no flush() or close() happens. The
	// worker must persist meta.json's generation before the segment bytes so a
	// surviving write cannot match the old snapshot.
	await disk.set(0, new Uint8Array([7]));
	const worker = workers[workers.length - 1];
	assert.ok(worker);
	worker.terminate();
	(disk as unknown as { stopFlushTimer?: () => void }).stopFlushTimer?.();

	const reloaded = await freshDisk("crash");
	const reference = reloaded.get_state();
	assert.equal(reference[3], "1", "the crash-surviving write advanced the persisted generation");
	assert.throws(
		() => reloaded.check_state(snapshot),
		/generation 0.*written after the snapshot/,
	);
	assert.deepEqual([...(await reloaded.get(0, 1))], [7], "the unflushed segment survived in the fake OPFS");
	await close(reloaded);
});

test("a size mismatch refuses to re-identify an existing disk", async () => {
	const disk = await freshDisk("size-refuse");
	const dir = root.entries.get("v64-opfs:size-refuse");
	assert.ok(dir instanceof FakeDirectoryHandle);
	const metaFile = dir.entries.get("meta.json");
	assert.ok(metaFile instanceof FakeFileHandle);
	const before = JSON.parse(new TextDecoder().decode(metaFile.data)) as { uuid: string; generation: number };
	await close(disk);

	const bigger = new OpfsDisk(64 * 1024 * 1024, "size-refuse");
	await assert.rejects(() => bigger.load(), /refusing to re-identify existing data/);
	const after = JSON.parse(new TextDecoder().decode(metaFile.data)) as { uuid: string; generation: number };
	assert.equal(after.uuid, before.uuid);
	assert.equal(after.generation, before.generation);
});
