import assert from "node:assert/strict";
import test from "node:test";

import { IdbDisk } from "../dist/index.js";

/**
 * The dirty-chunk cache is the difference between 11.7 MB/s (1 MiB
 * read-modify-write per guest write, 5.6 ms per set) and 311 MB/s (0.07 ms per
 * set) on the measured write path, so its contract is pinned here with a small
 * in-memory IndexedDB fake: writes coalesce into one record per 1 MiB chunk,
 * reads see unflushed data, flush()/close() and the dirty-byte cap commit,
 * snapshot calls refuse dirty state, and read errors are never turned into
 * zeroes.
 */

const CHUNK = 1024 * 1024;

interface FakeStore {
	records: Map<number, { index: number; data: ArrayBuffer }>;
	puts: number;
	gets: number;
	failGets: boolean;
}

function installFakeIndexedDb() {
	const stores = new Map<string, FakeStore>();

	const request = <T>(run: () => T): { onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void; result: T; error: Error | null } => {
		const req = {
			result: undefined as unknown as T,
			error: null as Error | null,
			onsuccess: undefined as (() => void) | undefined,
			onerror: undefined as (() => void) | undefined,
			onupgradeneeded: undefined as (() => void) | undefined,
		};
		setTimeout(() => {
			try {
				req.result = run();
				req.onsuccess?.();
			} catch (error) {
				req.error = error as Error;
				req.onerror?.();
			}
		}, 0);
		return req;
	};

	const fake = {
		open(name: string): unknown {
			return request(() => {
				let store = stores.get(name);
				if (!store) {
					store = { records: new Map(), puts: 0, gets: 0, failGets: false };
					stores.set(name, store);
				}
				const active = store;
				const db = {
					objectStoreNames: { contains: (value: string) => value === "chunks" },
					createObjectStore: () => undefined,
					close: () => undefined,
					transaction: (_names: string, _mode: string) => {
						// A real transaction completes only after every request in it
						// has finished; the fake tracks that so writeChunk() resolves
						// at the right time.
						const tx = {
							oncomplete: undefined as (() => void) | undefined,
							onerror: undefined as (() => void) | undefined,
							error: null as Error | null,
							pending: 0,
							offered: false,
							check() {
								if (this.pending === 0 && this.offered) setTimeout(() => this.oncomplete?.(), 0);
							},
							op(run: () => unknown) {
								this.pending++;
								const req = request(run);
								const original = req.onsuccess;
								const originalError = req.onerror;
								req.onsuccess = () => {
									original?.();
									this.pending--;
									this.check();
								};
								req.onerror = () => {
									originalError?.();
									this.pending--;
									this.check();
								};
								return req;
							},
							objectStore: () => ({
								get: (index: number) =>
									tx.op(() => {
										active.gets++;
										if (active.failGets) throw new Error("simulated read failure");
										return active.records.get(index);
									}),
								put: (record: { index: number; data: ArrayBuffer }) =>
									tx.op(() => {
										active.puts++;
										active.records.set(record.index, record);
										return undefined;
									}),
								count: () => tx.op(() => active.records.size),
							}),
						};
						setTimeout(() => {
							tx.offered = true;
							tx.check();
						}, 0);
						return tx;
					},
				};
				return db;
			}) as never;
		},
		deleteDatabase(): unknown {
			return request(() => undefined) as never;
		},
	};

	(globalThis as { indexedDB?: unknown }).indexedDB = fake;
	return stores;
}

const stores = installFakeIndexedDb();

async function freshDisk(name: string): Promise<IdbDisk> {
	const disk = new IdbDisk(8 * CHUNK, name);
	await disk.load();
	return disk;
}

function storeFor(name: string): FakeStore {
	const store = stores.get(`v64-disk:${name}`);
	assert.ok(store, `no fake store for ${name}`);
	return store;
}

test("sequential writes coalesce into one 1 MiB record per chunk", async () => {
	const disk = await freshDisk("coalesce");
	const store = storeFor("coalesce");

	// 64 guest-sized writes (64 KiB each) into the same 1 MiB chunk.
	const guestWrite = new Uint8Array(64 * 1024).fill(0xab);
	for (let offset = 0; offset < 4 * CHUNK; offset += guestWrite.length) {
		await disk.set(offset, guestWrite);
	}

	assert.equal(store.puts, 0, "no IndexedDB write should happen before a flush");
	assert.equal(disk.generation(), 64, "generation advances per set");

	await new Promise<void>((resolve) => disk.flush(() => resolve()));
	assert.equal(store.puts, 4, "one record per touched 1 MiB chunk");
	assert.equal(store.records.size, 4);

	const record = store.records.get(0);
	assert.ok(record);
	assert.equal(record.data.byteLength, CHUNK, "format v1: a record is a whole 1 MiB chunk");
	assert.deepEqual(new Uint8Array(record.data, 0, guestWrite.length), guestWrite);

	disk.close();
});

test("reads see unflushed writes", async () => {
	const disk = await freshDisk("read-your-writes");
	await disk.set(1234, new Uint8Array([1, 2, 3, 4]));
	const data = await disk.get(1234, 4);
	assert.deepEqual([...data], [1, 2, 3, 4]);
	disk.close();
});

test("the dirty-byte cap forces a commit before it is exceeded", async () => {
	const disk = await freshDisk("cap");
	const store = storeFor("cap");
	// DIRTY_LIMIT_BYTES is 32 MiB: 33 distinct dirty chunks must trigger a commit.
	for (let index = 0; index < 33; index++) {
		await disk.set(index * CHUNK, new Uint8Array([index & 0xff]));
	}
	assert.ok(store.puts >= 1, "a flush must happen once the dirty cap is reached");
	disk.close();
});

test("the flush timer commits without an explicit flush", async () => {
	const disk = await freshDisk("timer");
	const store = storeFor("timer");
	await disk.set(0, new Uint8Array([9]));
	assert.equal(store.puts, 0);
	await new Promise((resolve) => setTimeout(resolve, 1300));
	assert.ok(store.puts >= 1, "the periodic flush commits within ~1 s");
	disk.close();
});

test("snapshot calls refuse dirty state and accept a flushed disk", async () => {
	const disk = await freshDisk("snapshots");
	await disk.set(0, new Uint8Array([1]));
	assert.throws(() => disk.mark(), /dirty chunk/);
	assert.throws(() => disk.get_state(), /dirty chunk/);
	assert.throws(() => disk.set_state({ kind: "v64-idb-disk", name: "snapshots", generation: 1 }), /dirty chunk/);

	await new Promise<void>((resolve) => disk.flush(() => resolve()));
	assert.equal(disk.mark(), 1);
	assert.equal(disk.get_state().generation, 1);
	disk.close();
});

test("read errors propagate instead of returning zeroes", async () => {
	const disk = await freshDisk("read-error");
	const store = storeFor("read-error");
	store.failGets = true;

	let callbackError: unknown = null;
	let callbackBuffer: Uint8Array | null | undefined;
	await assert.rejects(
		disk.get(0, 16, (buffer, error) => {
			callbackBuffer = buffer;
			callbackError = error;
		}),
		/simulated read failure/,
	);
	assert.ok(callbackError instanceof Error);
	assert.equal(callbackBuffer, null, "no zero-filled buffer is handed to the caller");

	// A write must not silently overwrite real data with zeroes after a failed read.
	await assert.rejects(disk.set(0, new Uint8Array([1])), /simulated read failure/);
	disk.close();
});

test("close() commits dirty chunks before closing", async () => {
	const disk = await freshDisk("close-flush");
	const store = storeFor("close-flush");
	await disk.set(0, new Uint8Array([7]));
	assert.equal(store.puts, 0);
	await new Promise<void>((resolve) => disk.close(() => resolve()));
	assert.ok(store.puts >= 1, "close() flushes");
});

test("repeated reads of a committed chunk hit IndexedDB once", async () => {
	const disk = await freshDisk("read-cache");
	const store = storeFor("read-cache");
	store.records.set(2, { index: 2, data: new Uint8Array(CHUNK).fill(5).buffer });
	const parts = await Promise.all([disk.get(2 * CHUNK, 4096), disk.get(2 * CHUNK + 8192, 4096)]);
	parts.push(await disk.get(2 * CHUNK + 65536, 4096));
	assert.ok(parts.every((part) => part.every((byte) => byte === 5)));
	assert.equal(store.gets, 1, "one record load serves the concurrent and the later read");
	disk.close();
});

test("a read that started before a write does not leave its old chunk in the cache", async () => {
	const disk = await freshDisk("read-race");
	storeFor("read-race").records.set(0, { index: 0, data: new Uint8Array(CHUNK).fill(1).buffer });
	const early = disk.get(0, 1);
	const write = disk.set(0, new Uint8Array([2]));
	await Promise.all([early, write]);
	await new Promise<void>((resolve) => disk.flush(() => resolve()));
	assert.equal((await disk.get(0, 1))[0], 2, "the committed write is visible after the flush");
	await disk.set(0, new Uint8Array([3]));
	assert.equal((await disk.get(0, 1))[0], 3);
	await new Promise<void>((resolve) => disk.flush(() => resolve()));
	assert.deepEqual([...(await disk.get(0, 2))], [3, 1], "the cached chunk is the one that was committed");
	disk.close();
});

test("the read cache is bounded", async () => {
	const disk = new IdbDisk(300 * CHUNK, "read-bound");
	await disk.load();
	const store = storeFor("read-bound");
	for (let index = 0; index < 200; index++) await disk.get(index * CHUNK, 1);
	assert.equal(store.gets, 200);
	await disk.get(199 * CHUNK, 1);
	assert.equal(store.gets, 200, "a recent chunk is still cached");
	await disk.get(0, 1);
	assert.equal(store.gets, 201, "the least recently used chunk was evicted");
	disk.close();
});
