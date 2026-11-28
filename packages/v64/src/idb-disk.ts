/**
 * A sparse, persistent IDE disk for v64 backed by IndexedDB.
 *
 * v64's disk layer accepts a "buffer object of its own" that implements
 * get/set/load plus the write-back contract (flush, close, mark, generation,
 * get_state, set_state, check_state). This class implements that contract over
 * IndexedDB chunks, so a guest can install to a disk larger than memory and
 * keep the writes across stops and reloads. Only written chunks are stored;
 * unwritten ranges read as zeroes.
 *
 * Limits: one IndexedDB database per disk name; get_buffer (whole-image
 * snapshots) is refused above SNAPSHOT_MAX because a multi-GiB copy is not
 * viable in a browser; writes are committed per chunk, flush is a no-op.
 */

const CHUNK_SIZE = 1024 * 1024;
const SNAPSHOT_MAX = 256 * 1024 * 1024;
const DB_PREFIX = "v64-disk:";

interface ChunkRecord {
	index: number;
	data: ArrayBuffer;
}

export class IdbDisk {
	readonly byteLength: number;
	readonly name: string;
	/** v64 reads this from the disk descriptor. */
	readonly disk_option = "read_write";
	onload?: (event: { buffer: IdbDisk }) => void;
	private generationValue = 0;

	private db: IDBDatabase | null = null;
	private marked = 0;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(sizeBytes: number, name: string) {
		if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
			throw new RangeError("IdbDisk size must be a positive integer number of bytes");
		}
		if (!name) throw new Error("IdbDisk needs a name");
		this.byteLength = sizeBytes;
		this.name = name;
	}

	private dbName(): string {
		return `${DB_PREFIX}${this.name}`;
	}

	async load(): Promise<void> {
		this.db = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(this.dbName(), 1);
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains("chunks")) db.createObjectStore("chunks", { keyPath: "index" });
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error ?? new Error(`cannot open ${this.dbName()}`));
		});
		this.onload?.({ buffer: this });
	}

	private requireDb(): IDBDatabase {
		if (!this.db) throw new Error("IdbDisk is not loaded");
		return this.db;
	}

	private readChunk(index: number): Promise<ChunkRecord | undefined> {
		return new Promise((resolve, reject) => {
			const request = this.requireDb().transaction("chunks", "readonly").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result as ChunkRecord | undefined);
			request.onerror = () => reject(request.error);
		});
	}

	private writeChunk(record: ChunkRecord): Promise<void> {
		return new Promise((resolve, reject) => {
			const tx = this.requireDb().transaction("chunks", "readwrite");
			tx.objectStore("chunks").put(record);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}

	/** Serialise writes: IndexedDB transactions may otherwise interleave. */
	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	async get(start: number, length: number, fn?: (buffer: Uint8Array) => void): Promise<Uint8Array> {
		const out = new Uint8Array(length);
		const first = Math.floor(start / CHUNK_SIZE);
		const last = Math.floor((start + length - 1) / CHUNK_SIZE);
		for (let index = first; index <= last; index++) {
			const record = await this.readChunk(index);
			if (!record) continue;
			const chunk = new Uint8Array(record.data);
			const chunkStart = index * CHUNK_SIZE;
			const from = Math.max(start, chunkStart);
			const to = Math.min(start + length, chunkStart + chunk.length);
			if (to > from) out.set(chunk.subarray(from - chunkStart, to - chunkStart), from - start);
		}
		fn?.(out);
		return out;
	}

	/** v64's block layer API: get(offset, length, callback(Uint8Array)). */
	get_cb(start: number, length: number, fn: (buffer: Uint8Array) => void): void {
		void this.get(start, length).then(fn, () => fn(new Uint8Array(length)));
	}

	async set(start: number, data: ArrayBuffer | Uint8Array, fn?: () => void): Promise<void> {
		const source = data instanceof Uint8Array ? data : new Uint8Array(data);
		await this.enqueue(async () => {
			const first = Math.floor(start / CHUNK_SIZE);
			const last = Math.floor((start + source.length - 1) / CHUNK_SIZE);
			for (let index = first; index <= last; index++) {
				const chunkStart = index * CHUNK_SIZE;
				const from = Math.max(start, chunkStart);
				const to = Math.min(start + source.length, chunkStart + CHUNK_SIZE);
				if (to <= from) continue;
				const record = await this.readChunk(index);
				const chunk = new Uint8Array(CHUNK_SIZE);
				if (record) chunk.set(new Uint8Array(record.data));
				chunk.set(source.subarray(from - start, to - start), from - chunkStart);
				await this.writeChunk({ index, data: chunk.buffer });
			}
			this.generationValue++;
		});
		fn?.();
	}

	/** v64's block layer API: set(offset, data, callback). */
	set_cb(start: number, data: ArrayBuffer | Uint8Array, fn: () => void): void {
		void this.set(start, data).then(fn, fn);
	}

	/** Alias used by some v64 buffers. */
	get_and_cache(start: number, length: number, fn: (buffer: Uint8Array) => void): void {
		this.get_cb(start, length, fn);
	}

	get_from_cache(start: number, length: number): Uint8Array | undefined {
		return undefined;
	}

	/** The write-back contract expects `generation` to be a function. */
	generation(): number {
		return this.generationValue;
	}

	flush(fn?: () => void): void {
		// Writes are committed by their own transaction before set() resolves.
		fn?.();
	}

	close(fn?: () => void): void {
		this.db?.close();
		this.db = null;
		fn?.();
	}

	/** Snapshot contract: mark the generation that a snapshot refers to. */
	mark(): number {
		this.marked = this.generationValue;
		return this.marked;
	}

	get_state(): { kind: "v64-idb-disk"; name: string; size: number; generation: number } {
		return { kind: "v64-idb-disk", name: this.name, size: this.byteLength, generation: this.generationValue };
	}

	set_state(state: { kind?: string; name?: string; generation?: number }): void {
		if (state.kind !== "v64-idb-disk" || state.name !== this.name) {
			throw new Error("IdbDisk state does not belong to this disk");
		}
		this.generationValue = Number(state.generation ?? 0);
	}

	check_state(state: { generation?: number }): boolean {
		return Number(state.generation ?? 0) === this.generationValue;
	}

	/** Whole-image reads are limited to small disks (snapshots). */
	async get_buffer(fn?: (buffer: Uint8Array) => void): Promise<Uint8Array> {
		if (this.byteLength > SNAPSHOT_MAX) {
			throw new Error(`get_buffer is not supported for a ${this.byteLength}-byte IdbDisk (limit ${SNAPSHOT_MAX})`);
		}
		return this.get(0, this.byteLength, fn);
	}
}

/** Remove a persistent disk, e.g. for a clean reinstall. */
export async function deleteIdbDisk(name: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(`${DB_PREFIX}${name}`);
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error(`delete of ${name} is blocked by an open connection`));
	});
}
