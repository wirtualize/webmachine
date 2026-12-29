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
 * Writes go through a dirty-chunk cache. A guest 64 KiB write used to cost a
 * read-modify-write of a whole 1 MiB record plus a structured clone and an
 * IndexedDB transaction on the renderer thread that also runs guest code, which
 * measured 11.7 MB/s and 5.6 ms per set while both emulated CPUs spun on the
 * ATA status register. The cache coalesces writes into the same 1 MiB record
 * (measured 311 MB/s and 0.07 ms per set), commits them on the guest's ATA
 * FLUSH CACHE (flush), on close/destroy and at most FLUSH_INTERVAL_MS after the
 * first dirty write, and caps the volatile window at DIRTY_LIMIT_BYTES. The
 * on-disk format is unchanged: one `{ index, data }` record per 1 MiB chunk,
 * so preload-disk.mjs, dump-idb-chunks.mjs and patch-idb-chunks.mjs keep
 * working.
 *
 * Reads keep the most recently used committed chunks (READ_CACHE_CHUNKS).
 * Windows reads 4-10 KiB at a time, and each of those used to structured-clone
 * a whole 1 MiB record out of IndexedDB.
 *
 * Limits: one IndexedDB database per disk name; get_buffer (whole-image
 * snapshots) is refused above SNAPSHOT_MAX because a multi-GiB copy is not
 * viable in a browser; a disk with dirty chunks refuses mark/get_state/
 * set_state instead of snapshotting uncommitted data; there is no cross-tab
 * writer lock (pre-existing, see packages/core/src/machine.ts for that guard).
 */

const CHUNK_SIZE = 1024 * 1024;
const SNAPSHOT_MAX = 256 * 1024 * 1024;
const DB_PREFIX = "v64-disk:";
/** Upper bound on uncommitted data; beyond this a set() commits before returning. */
const DIRTY_LIMIT_BYTES = 32 * 1024 * 1024;
/** Longest a written byte may stay only in memory without a guest flush. */
const FLUSH_INTERVAL_MS = 1000;
/** Committed 1 MiB chunks kept for reads (least recently used goes first). */
const READ_CACHE_CHUNKS = 128;

interface ChunkRecord {
	index: number;
	data: ArrayBuffer;
}

/** Disk callbacks follow v64's `(buffer, error)` / `(error)` conventions. */
type ReadCallback = (buffer?: Uint8Array | null, error?: unknown) => void;
type WriteCallback = (error?: unknown) => void;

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
	/** Dirty 1 MiB chunks, keyed by index; reads must prefer these. */
	private dirty = new Map<number, Uint8Array>();
	private dirtyBytes = 0;
	/** Committed chunks in LRU order; `undefined` is a chunk that was never written. */
	private clean = new Map<number, ChunkRecord | undefined>();
	/** Chunk reads in flight. A commit drops its entry, so a read that started before it is not cached. */
	private loading = new Map<number, Promise<ChunkRecord | undefined>>();
	private flushTimer: ReturnType<typeof setInterval> | null = null;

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
		this.startFlushTimer();
		this.onload?.({ buffer: this });
	}

	private startFlushTimer(): void {
		if (this.flushTimer) return;
		this.flushTimer = setInterval(() => {
			if (this.dirtyBytes === 0 || !this.db) return;
			void this.flushAll().catch(() => undefined);
		}, FLUSH_INTERVAL_MS);
		// Node keeps the process alive for an idle interval; browsers have no unref.
		(this.flushTimer as { unref?: () => void }).unref?.();
	}

	private stopFlushTimer(): void {
		if (!this.flushTimer) return;
		clearInterval(this.flushTimer);
		this.flushTimer = null;
	}

	private requireDb(): IDBDatabase {
		if (!this.db) throw new Error("IdbDisk is not loaded");
		return this.db;
	}

	private remember(index: number, record: ChunkRecord | undefined): void {
		this.clean.delete(index);
		this.clean.set(index, record);
		if (this.clean.size > READ_CACHE_CHUNKS) {
			const oldest = this.clean.keys().next();
			if (!oldest.done) this.clean.delete(oldest.value);
		}
	}

	/** A committed chunk. Callers copy out of the record and never write to it. */
	private readChunk(index: number): Promise<ChunkRecord | undefined> {
		if (this.clean.has(index)) {
			const record = this.clean.get(index);
			this.remember(index, record);
			return Promise.resolve(record);
		}
		const pending = this.loading.get(index);
		if (pending) return pending;
		const load = new Promise<ChunkRecord | undefined>((resolve, reject) => {
			const request = this.requireDb().transaction("chunks", "readonly").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result as ChunkRecord | undefined);
			request.onerror = () => reject(request.error ?? new Error(`cannot read chunk ${index}`));
		}).then(
			(record) => {
				if (this.loading.get(index) === load) {
					this.loading.delete(index);
					this.remember(index, record);
				}
				return record;
			},
			(error) => {
				if (this.loading.get(index) === load) this.loading.delete(index);
				throw error;
			},
		);
		this.loading.set(index, load);
		return load;
	}

	private async writeChunk(record: ChunkRecord): Promise<void> {
		this.loading.delete(record.index);
		this.clean.delete(record.index);
		await new Promise<void>((resolve, reject) => {
			const tx = this.requireDb().transaction("chunks", "readwrite");
			tx.objectStore("chunks").put(record);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error ?? new Error(`cannot write chunk ${record.index}`));
		});
		this.loading.delete(record.index);
		this.remember(record.index, record);
	}

	/** Serialise writes and flushes: IndexedDB transactions may otherwise interleave. */
	private enqueue<T>(work: () => Promise<T>): Promise<T> {
		const next = this.queue.then(work, work);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Commit every dirty chunk; reads keep working from the cache meanwhile. */
	private flushAll(): Promise<void> {
		return this.enqueue(async () => {
			const entries = [...this.dirty.entries()];
			for (const [index, chunk] of entries) {
				await this.writeChunk({ index, data: chunk.buffer as ArrayBuffer });
				this.dirty.delete(index);
				this.dirtyBytes -= chunk.byteLength;
			}
			if (this.dirtyBytes < 0) this.dirtyBytes = 0;
		});
	}

	/** Copy one chunk's visible bytes into `out`, preferring the dirty cache. */
	private async readRange(start: number, length: number): Promise<Uint8Array> {
		const out = new Uint8Array(length);
		const first = Math.floor(start / CHUNK_SIZE);
		const last = Math.floor((start + length - 1) / CHUNK_SIZE);
		for (let index = first; index <= last; index++) {
			const chunkStart = index * CHUNK_SIZE;
			const from = Math.max(start, chunkStart);
			const to = Math.min(start + length, chunkStart + CHUNK_SIZE);
			if (to <= from) continue;
			const cached = this.dirty.get(index);
			if (cached) {
				out.set(cached.subarray(from - chunkStart, to - chunkStart), from - start);
				continue;
			}
			const record = await this.readChunk(index);
			if (!record) continue;
			const chunk = new Uint8Array(record.data);
			out.set(chunk.subarray(from - chunkStart, to - chunkStart), from - start);
		}
		return out;
	}

	async get(start: number, length: number, fn?: ReadCallback): Promise<Uint8Array> {
		let out: Uint8Array;
		try {
			out = await this.readRange(start, length);
		} catch (error) {
			// Never turn a read error into zeroes: the caller (and a later write)
			// would corrupt real data with them.
			fn?.(null, error);
			throw error;
		}
		fn?.(out);
		return out;
	}

	/** v64's block layer API: get(offset, length, callback(Uint8Array)). */
	get_cb(start: number, length: number, fn: ReadCallback): void {
		void this.get(start, length).then(
			(buffer) => fn(buffer),
			(error) => fn(null, error),
		);
	}

	async set(start: number, data: ArrayBuffer | Uint8Array, fn?: WriteCallback): Promise<void> {
		const source = data instanceof Uint8Array ? data : new Uint8Array(data);
		if (source.length === 0) {
			fn?.();
			return;
		}
		try {
			await this.enqueue(async () => {
				const first = Math.floor(start / CHUNK_SIZE);
				const last = Math.floor((start + source.length - 1) / CHUNK_SIZE);
				for (let index = first; index <= last; index++) {
					const chunkStart = index * CHUNK_SIZE;
					const from = Math.max(start, chunkStart);
					const to = Math.min(start + source.length, chunkStart + CHUNK_SIZE);
					if (to <= from) continue;
					let chunk = this.dirty.get(index);
					if (!chunk) {
						const record = await this.readChunk(index);
						chunk = new Uint8Array(CHUNK_SIZE);
						if (record) chunk.set(new Uint8Array(record.data));
						this.dirty.set(index, chunk);
						this.dirtyBytes += CHUNK_SIZE;
					}
					chunk.set(source.subarray(from - start, to - start), from - chunkStart);
				}
				this.generationValue++;
			});
			// Outside the queue: flushAll() enqueues, and awaiting it inside would
			// chain onto the promise it is already running under (deadlock).
			if (this.dirtyBytes >= DIRTY_LIMIT_BYTES) await this.flushAll();
		} catch (error) {
			fn?.(error);
			throw error;
		}
		fn?.();
	}

	/** v64's block layer API: set(offset, data, callback(error?)). */
	set_cb(start: number, data: ArrayBuffer | Uint8Array, fn: WriteCallback): void {
		void this.set(start, data).then(
			() => fn(),
			(error) => fn(error),
		);
	}

	/** Alias used by some v64 buffers. */
	get_and_cache(start: number, length: number, fn: ReadCallback): void {
		this.get_cb(start, length, fn);
	}

	get_from_cache(start: number, length: number): Uint8Array | undefined {
		return undefined;
	}

	/** The write-back contract expects `generation` to be a function. */
	generation(): number {
		return this.generationValue;
	}

	/** ATA FLUSH CACHE / when-writes-done: commit the dirty chunks. */
	flush(fn?: WriteCallback): void {
		void this.flushAll().then(
			() => fn?.(),
			(error) => fn?.(error),
		);
	}

	close(fn?: WriteCallback): void {
		this.stopFlushTimer();
		void this.flushAll()
			.then(
				() => fn?.(),
				(error) => fn?.(error),
			)
			.finally(() => {
				this.clean.clear();
				this.loading.clear();
				this.db?.close();
				this.db = null;
			});
	}

	private assertClean(operation: string): void {
		if (this.dirtyBytes > 0) {
			throw new Error(
				`IdbDisk ${this.name} has ${this.dirty.size} dirty chunk(s); flush before ${operation}`,
			);
		}
	}

	/** Snapshot contract: mark the generation that a snapshot refers to. */
	mark(): number {
		this.assertClean("marking a snapshot");
		this.marked = this.generationValue;
		return this.marked;
	}

	get_state(): { kind: "v64-idb-disk"; name: string; size: number; generation: number } {
		this.assertClean("reading disk state");
		return { kind: "v64-idb-disk", name: this.name, size: this.byteLength, generation: this.generationValue };
	}

	set_state(state: { kind?: string; name?: string; generation?: number }): void {
		if (state.kind !== "v64-idb-disk" || state.name !== this.name) {
			throw new Error("IdbDisk state does not belong to this disk");
		}
		this.assertClean("restoring disk state");
		this.generationValue = Number(state.generation ?? 0);
	}

	check_state(state: { generation?: number }): boolean {
		return Number(state.generation ?? 0) === this.generationValue;
	}

	/** Whole-image reads are limited to small disks (snapshots). */
	async get_buffer(fn?: ReadCallback): Promise<Uint8Array> {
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
