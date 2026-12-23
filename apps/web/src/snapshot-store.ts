/**
 * Crash-safe IndexedDB storage for streamed snapshots.
 *
 * One store holds the published record under `latest` (the chunk manifest plus
 * the page's own fields) and the chunks under `<slot><index>`. There are two
 * slots and `latest` names the one it uses. A save writes its chunks into the
 * other slot and publishes in a single transaction that writes `latest` and
 * deletes the old slot. Until that transaction commits, the previous snapshot
 * is complete and untouched, so a tab closed at any moment leaves either the
 * old snapshot or the new one, plus at most one slot of orphans that the next
 * open or save removes.
 *
 * The first slot uses the key names older builds used, so their snapshots read
 * back unchanged and a snapshot in that slot is readable by them.
 */
import {
	isSnapshotChunkManifest,
	type SnapshotChunkManifest,
	type SnapshotChunkReader,
	type SnapshotChunkSink,
} from "@wirtualize/webmachine";

const DATABASE = "webmachine-snapshots";
const STORE = "snapshots";
const LATEST = "latest";
const SLOTS = ["latest:chunk:", "alternate:chunk:"] as const;
type Slot = (typeof SLOTS)[number];
/** Writers exclude each other and readers, across tabs. */
const LOCK = "webmachine-snapshots";
/**
 * How much one read transaction may fetch ahead of the decoder. Small chunks
 * then do not cost a transaction each, and memory stays bounded.
 */
const READ_AHEAD_BYTES = 16 * 1024 * 1024;

export interface SnapshotSaveStats {
	/** IndexedDB transactions this save used. */
	transactions: number;
	/** Time spent waiting for IndexedDB. */
	writeMs: number;
}

export interface SnapshotLoadStats {
	transactions: number;
	readMs: number;
}

/** Every key of a slot: a decimal suffix sorts below U+FFFF. */
function slotRange(slot: Slot): IDBKeyRange {
	return IDBKeyRange.bound(slot, `${slot}\uffff`);
}

/** The slot a published record uses; records from before slots have no field. */
function slotOf(record: unknown): Slot {
	const named = (record as { chunkSlot?: unknown } | null | undefined)?.chunkSlot;
	if (named === undefined) return SLOTS[0];
	const slot = SLOTS.find((entry) => entry === named);
	if (!slot) throw new Error(`snapshot: the saved snapshot names an unknown chunk slot ${JSON.stringify(named)}`);
	return slot;
}

function otherSlot(record: unknown): Slot {
	let used: Slot;
	try {
		used = slotOf(record);
	} catch {
		// Written by something newer: unusable here, and about to be replaced.
		used = SLOTS[0];
	}
	return used === SLOTS[0] ? SLOTS[1] : SLOTS[0];
}

/**
 * The manifest of a stored record. It is either the record itself or its
 * `manifest` field; anything else (a legacy whole-container record) has none.
 */
export function storedManifest(value: unknown): SnapshotChunkManifest | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const nested = (value as { manifest?: unknown }).manifest;
	if (isSnapshotChunkManifest(nested)) return nested;
	return isSnapshotChunkManifest(value) ? value : undefined;
}

export function storedBytes(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return undefined;
}

export class SnapshotStore {
	private constructor(private readonly database: IDBDatabase) {
		// Do not block another tab that upgrades or deletes the database.
		database.onversionchange = () => database.close();
	}

	/** Undefined when IndexedDB is missing or refuses to open. */
	static open(): Promise<SnapshotStore | undefined> {
		return new Promise((resolve) => {
			if (typeof indexedDB === "undefined") return resolve(undefined);
			const request = indexedDB.open(DATABASE, 1);
			request.onupgradeneeded = () => {
				if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
			};
			request.onsuccess = () => resolve(new SnapshotStore(request.result));
			request.onerror = () => {
				console.error("[webmachine] snapshot IndexedDB open failed", request.error);
				resolve(undefined);
			};
		});
	}

	close(): void {
		this.database.close();
	}

	/** The published record, or undefined. */
	async latest(): Promise<unknown> {
		let value: unknown;
		await this.run("readonly", (store) => {
			const request = store.get(LATEST);
			request.onsuccess = () => {
				value = request.result;
			};
		});
		return value;
	}

	/**
	 * Remove chunks an interrupted save left behind. Skipped while any tab is
	 * saving or restoring: those chunks may be that save in progress.
	 */
	async sweep(): Promise<void> {
		await withLock("exclusive", true, () =>
			this.run("readwrite", (store) => {
				const request = store.get(LATEST);
				request.onsuccess = () => {
					store.delete(slotRange(otherSlot(request.result)));
					if (request.result === undefined) store.delete(slotRange(SLOTS[0]));
				};
			}),
		);
	}

	/** Delete the published snapshot and every chunk. */
	async clear(): Promise<void> {
		await withLock("exclusive", false, () =>
			this.run("readwrite", (store) => {
				store.delete(LATEST);
				for (const slot of SLOTS) store.delete(slotRange(slot));
			}),
		);
	}

	/**
	 * Run a streamed save into this store. `fields` is asked at the commit, when
	 * the data disk is sealed, for what to publish next to the manifest.
	 *
	 * On any failure the unpublished chunks are removed and the snapshot that
	 * was published before stays as it was.
	 */
	async save(
		fields: () => Record<string, unknown>,
		stream: (sink: SnapshotChunkSink) => Promise<SnapshotChunkManifest>,
	): Promise<{ manifest: SnapshotChunkManifest; stats: SnapshotSaveStats }> {
		const stats: SnapshotSaveStats = { transactions: 0, writeMs: 0 };
		const run = async (
			body: (store: IDBObjectStore, tx: IDBTransaction) => void,
			durability?: IDBTransactionDurability,
		): Promise<void> => {
			const started = performance.now();
			stats.transactions++;
			try {
				await this.run("readwrite", body, durability);
			} finally {
				stats.writeMs += performance.now() - started;
			}
		};
		const manifest = await withLock("exclusive", false, async () => {
			let slot: Slot = SLOTS[0];
			await run((store) => {
				const request = store.get(LATEST);
				request.onsuccess = () => {
					// With nothing published both slots are free; keep the old names.
					slot = request.result === undefined ? SLOTS[0] : otherSlot(request.result);
					store.delete(slotRange(slot));
				};
			});
			let published = false;
			return stream({
				// put() clones synchronously, so the borrowed buffer needs no copy.
				write: (index, bytes) => run((store) => void store.put(bytes, `${slot}${index}`)),
				commit: async (manifest) => {
					let stored = -1;
					await run((store, tx) => {
						const count = store.count(slotRange(slot));
						count.onsuccess = () => {
							stored = count.result;
							if (stored !== manifest.chunks) return tx.abort();
							store.put({ ...fields(), ...manifest, chunkSlot: slot }, LATEST);
							for (const old of SLOTS) if (old !== slot) store.delete(slotRange(old));
						};
						// `strict`: on disk, not only in the browser, before the machine goes.
					}, "strict").catch((error: unknown) => {
						if (stored >= 0 && stored !== manifest.chunks) {
							throw new Error(`the store has ${stored} chunks but the manifest needs ${manifest.chunks}`);
						}
						throw error;
					});
					published = true;
				},
				abort: () =>
					run((store) => {
						store.delete(slotRange(slot));
						if (published) store.delete(LATEST);
					}),
			});
		});
		return { manifest, stats };
	}

	/**
	 * Read the published chunks for a streamed restore. `use` gets the reader;
	 * no other tab can replace the snapshot until it settles.
	 */
	load<T>(record: unknown, use: (read: SnapshotChunkReader, stats: SnapshotLoadStats) => Promise<T>): Promise<T> {
		const manifest = storedManifest(record);
		if (!manifest) throw new Error("snapshot: the saved record has no chunk manifest");
		const slot = slotOf(record);
		const stats: SnapshotLoadStats = { transactions: 0, readMs: 0 };
		const ahead = new Map<number, Uint8Array | undefined>();
		let given: Uint8Array | undefined;
		const read: SnapshotChunkReader = async (index) => {
			// Asking for the next chunk ends the use of the last one. Free it now:
			// the whole container can pass through before a garbage collection.
			(given?.buffer as { transfer?: (length: number) => unknown } | undefined)?.transfer?.(0);
			given = undefined;
			if (!ahead.has(index)) {
				const started = performance.now();
				stats.transactions++;
				await this.fetchAhead(slot, index, manifest, ahead);
				stats.readMs += performance.now() - started;
			}
			given = ahead.get(index);
			ahead.delete(index);
			return given;
		};
		return withLock("shared", false, () => use(read, stats));
	}

	private fetchAhead(
		slot: Slot,
		first: number,
		manifest: SnapshotChunkManifest,
		into: Map<number, Uint8Array | undefined>,
	): Promise<void> {
		return this.run("readonly", (store) => {
			let held = 0;
			const get = (index: number): void => {
				const request = store.get(`${slot}${index}`);
				request.onsuccess = () => {
					const bytes = storedBytes(request.result);
					// Older builds stored each chunk as a view that carries the whole
					// container's buffer: keep only the piece.
					const own = bytes && bytes.byteLength < bytes.buffer.byteLength ? bytes.slice() : bytes;
					into.set(index, own);
					if (!bytes) return;
					held += bytes.buffer.byteLength;
					if (index + 1 < manifest.chunks && held + manifest.chunkBytes <= READ_AHEAD_BYTES) get(index + 1);
				};
			};
			get(first);
		});
	}

	/** One transaction; resolves when it is complete and rejects with its error. */
	private run(
		mode: IDBTransactionMode,
		body: (store: IDBObjectStore, tx: IDBTransaction) => void,
		durability: IDBTransactionDurability = "default",
	): Promise<void> {
		return new Promise((resolve, reject) => {
			const tx = this.database.transaction(STORE, mode, { durability });
			tx.oncomplete = () => resolve();
			// A failed request aborts its transaction, so this sees every failure.
			tx.onabort = () => reject(tx.error ?? new Error("snapshot: the IndexedDB transaction was aborted"));
			body(tx.objectStore(STORE), tx);
		});
	}
}

/** `ifIdle` skips `task` instead of waiting. Without Web Locks (an insecure page) tabs do not exclude each other. */
async function withLock<T>(mode: LockMode, ifIdle: false, task: () => Promise<T>): Promise<T>;
async function withLock<T>(mode: LockMode, ifIdle: true, task: () => Promise<T>): Promise<T | undefined>;
async function withLock<T>(mode: LockMode, ifIdle: boolean, task: () => Promise<T>): Promise<T | undefined> {
	const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
	if (!locks?.request) return task();
	return locks.request(LOCK, { mode, ifAvailable: ifIdle }, (lock) => (lock ? task() : undefined));
}
