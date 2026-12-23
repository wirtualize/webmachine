/**
 * Layout of the snapshot database, and the one read that both the page and
 * snapshot-read-worker.ts do. No imports: the worker is started often.
 */
export const DATABASE = "webmachine-snapshots";
export const STORE = "snapshots";
export const LATEST = "latest";

export interface ChunkRun {
	/** Key prefix of the slot that holds the chunks. */
	slot: string;
	first: number;
	/** Chunks in the snapshot, and their size. */
	chunks: number;
	chunkBytes: number;
	/** Stop before the records read exceed this; at least one chunk is read. */
	budgetBytes: number;
}

export function storedBytes(value: unknown): Uint8Array<ArrayBuffer> | undefined {
	if (value instanceof Uint8Array) return value as Uint8Array<ArrayBuffer>;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer as ArrayBuffer, value.byteOffset, value.byteLength);
	return undefined;
}

/**
 * Read consecutive chunks in one transaction. The result ends with `undefined`
 * where a chunk is missing.
 */
export function readChunkRun(database: IDBDatabase, run: ChunkRun): Promise<Array<Uint8Array<ArrayBuffer> | undefined>> {
	return new Promise((resolve, reject) => {
		const read: Array<Uint8Array<ArrayBuffer> | undefined> = [];
		const tx = database.transaction(STORE, "readonly");
		tx.oncomplete = () => resolve(read);
		tx.onabort = () => reject(tx.error ?? new Error("snapshot: reading the stored chunks was aborted"));
		const store = tx.objectStore(STORE);
		let loaded = 0;
		const next = (index: number): void => {
			const request = store.get(`${run.slot}${index}`);
			request.onsuccess = () => {
				const bytes = storedBytes(request.result);
				// Older builds stored each chunk as a view that carries the whole
				// container's buffer: keep only the piece.
				read.push(bytes && bytes.byteLength < bytes.buffer.byteLength ? bytes.slice() : bytes);
				if (!bytes) return;
				loaded += bytes.buffer.byteLength;
				if (index + 1 < run.chunks && loaded + run.chunkBytes <= run.budgetBytes) next(index + 1);
			};
		};
		next(run.first);
	});
}
