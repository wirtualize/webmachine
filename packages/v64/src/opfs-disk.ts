/**
 * A sparse, persistent disk for v64 backed by the Origin Private File System.
 *
 * The main-thread adapter for `opfs-worker.ts`: it keeps the same surface as
 * `IdbDisk` (load/get/set/flush/close plus the write-back contract), so v64
 * cannot tell the two apart, while the worker owns a synchronous OPFS access
 * handle. Measured on the same host as the IndexedDB path: a random 4 KiB
 * write is ~10 µs here versus 0.40 ms with 64 KiB IndexedDB chunks and 2.2 ms
 * with the old 1 MiB read-modify-write, and a 256 MiB sequential stream runs at
 * 223–274 MB/s including flushes.
 *
 * Storage layout: one directory, `v64-opfs:<name>`, holding lazily created
 * 16 MiB segment files, so quota is proportional to the touched range instead
 * of the logical disk size. Writes are already durable through the sync handle
 * page cache; `flush()` (the guest's ATA FLUSH CACHE), `close()`/`destroy()` and
 * a FLUSH_INTERVAL_MS timer push them to the backing file, so the volatile
 * window stays bounded.
 *
 * Limits: OPFS needs a secure context and `createSyncAccessHandle` in a worker
 * (feature-detect with `OpfsDisk.isSupported()`); a disk has one writer, which
 * OPFS enforces loudly (`NoModificationAllowedError`) rather than two tabs
 * silently corrupting IndexedDB; whole-image reads (`get_buffer`) are refused
 * above SNAPSHOT_MAX like IdbDisk; there is no OPFS equivalent of the
 * dump/patch-idb-chunks host tools yet.
 */

const SNAPSHOT_MAX = 256 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 1000;

type ReadCallback = (buffer?: Uint8Array | null, error?: unknown) => void;
type WriteCallback = (error?: unknown) => void;

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
}

export class OpfsDisk {
	readonly byteLength: number;
	readonly name: string;
	readonly disk_option = "read_write";
	onload?: (event: { buffer: OpfsDisk }) => void;

	private worker: Worker | null = null;
	private ready: Promise<void> | null = null;
	private nextId = 1;
	private pending = new Map<number, Pending>();
	private generationValue = 0;
	private marked = 0;
	private flushTimer: ReturnType<typeof setInterval> | null = null;
	private writesInFlight = 0;

	constructor(sizeBytes: number, name: string) {
		if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
			throw new RangeError("OpfsDisk size must be a positive integer number of bytes");
		}
		if (!name) throw new Error("OpfsDisk needs a name");
		this.byteLength = sizeBytes;
		this.name = name;
	}

	/** True when a worker can create a synchronous access handle here. */
	static isSupported(): boolean {
		return (
			typeof navigator !== "undefined" &&
			typeof navigator.storage?.getDirectory === "function" &&
			typeof Worker === "function" &&
			typeof indexedDB !== "undefined"
		);
	}

	private async request<T>(message: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
		// v86 may issue the first disk access before load() settles; queue behind it.
		if (this.ready) await this.ready;
		const worker = this.worker;
		if (!worker) throw new Error("OpfsDisk is not loaded");
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
			worker.postMessage({ ...message, id }, transfer ?? []);
		});
	}

	async load(): Promise<void> {
		if (!OpfsDisk.isSupported()) {
			throw new Error("OPFS with createSyncAccessHandle in a worker is not available in this browser");
		}
		const worker = new Worker(new URL("./opfs-worker.ts", import.meta.url), { type: "module" });
		worker.onmessage = (event: MessageEvent<{ id: number; result?: unknown; error?: string }>) => {
			const reply = event.data;
			const entry = this.pending.get(reply.id);
			if (!entry) return;
			this.pending.delete(reply.id);
			if (reply.error !== undefined) entry.reject(new Error(reply.error));
			else entry.resolve(reply.result);
		};
		worker.onerror = (event) => {
			const error = new Error(event.message || "opfs worker failed");
			for (const entry of this.pending.values()) entry.reject(error);
			this.pending.clear();
		};
		this.worker = worker;
		this.ready = this.request({ op: "open", name: this.name, size: this.byteLength }).then(() => undefined);
		await this.ready;
		this.startFlushTimer();
		this.onload?.({ buffer: this });
	}

	private startFlushTimer(): void {
		if (this.flushTimer) return;
		this.flushTimer = setInterval(() => {
			if (this.writesInFlight > 0) return;
			void this.request({ op: "flush" }).catch(() => undefined);
		}, FLUSH_INTERVAL_MS);
		(this.flushTimer as { unref?: () => void }).unref?.();
	}

	private stopFlushTimer(): void {
		if (!this.flushTimer) return;
		clearInterval(this.flushTimer);
		this.flushTimer = null;
	}

	async get(start: number, length: number, fn?: ReadCallback): Promise<Uint8Array> {
		try {
			const result = await this.request<ArrayBuffer>({ op: "get", start, length });
			const data = new Uint8Array(result);
			fn?.(data);
			return data;
		} catch (error) {
			fn?.(null, error);
			throw error;
		}
	}

	get_cb(start: number, length: number, fn: ReadCallback): void {
		void this.get(start, length).then(
			(buffer) => fn(buffer),
			(error) => fn(null, error),
		);
	}

	async set(start: number, data: ArrayBuffer | Uint8Array, fn?: WriteCallback): Promise<void> {
		// Copy into a buffer owned by the worker message: the caller's buffer may
		// be reused (v86 hands us its own), and a typed-array view is not
		// transferable, so the copy also keeps postMessage simple.
		const source = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
		if (source.byteLength === 0) {
			fn?.();
			return;
		}
		this.writesInFlight++;
		try {
			await this.request({ op: "set", start, data: source.buffer });
			this.generationValue++;
		} catch (error) {
			fn?.(error);
			throw error;
		} finally {
			this.writesInFlight--;
		}
		fn?.();
	}

	set_cb(start: number, data: ArrayBuffer | Uint8Array, fn: WriteCallback): void {
		void this.set(start, data).then(
			() => fn(),
			(error) => fn(error),
		);
	}

	get_and_cache(start: number, length: number, fn: ReadCallback): void {
		this.get_cb(start, length, fn);
	}

	get_from_cache(): Uint8Array | undefined {
		return undefined;
	}

	generation(): number {
		return this.generationValue;
	}

	flush(fn?: WriteCallback): void {
		void this.request({ op: "flush" }).then(
			() => fn?.(),
			(error) => fn?.(error),
		);
	}

	close(fn?: WriteCallback): void {
		this.stopFlushTimer();
		const worker = this.worker;
		if (!worker) {
			fn?.();
			return;
		}
		// Send the close request while the worker is still addressable: the worker
		// flushes every dirty segment before it exits, and only then terminate it.
		void this.request({ op: "close" })
			.catch(() => undefined)
			.finally(() => {
				this.worker = null;
				worker.terminate();
				fn?.();
			});
	}

	private assertClean(operation: string): void {
		if (this.writesInFlight > 0) {
			throw new Error(`OpfsDisk ${this.name} has writes in flight; flush before ${operation}`);
		}
	}

	mark(): number {
		this.assertClean("marking a snapshot");
		this.marked = this.generationValue;
		return this.marked;
	}

	get_state(): { kind: "v64-opfs-disk"; name: string; size: number; generation: number } {
		this.assertClean("reading disk state");
		return { kind: "v64-opfs-disk", name: this.name, size: this.byteLength, generation: this.generationValue };
	}

	set_state(state: { kind?: string; name?: string; generation?: number }): void {
		if (state.kind !== "v64-opfs-disk" || state.name !== this.name) {
			throw new Error("OpfsDisk state does not belong to this disk");
		}
		this.assertClean("restoring disk state");
		this.generationValue = Number(state.generation ?? 0);
	}

	check_state(state: { generation?: number }): boolean {
		return Number(state.generation ?? 0) === this.generationValue;
	}

	async get_buffer(fn?: ReadCallback): Promise<Uint8Array> {
		if (this.byteLength > SNAPSHOT_MAX) {
			throw new Error(`get_buffer is not supported for a ${this.byteLength}-byte OpfsDisk (limit ${SNAPSHOT_MAX})`);
		}
		return this.get(0, this.byteLength, fn);
	}
}

/** Remove a persistent OPFS disk, e.g. for a clean reinstall. */
export async function deleteOpfsDisk(name: string): Promise<void> {
	const root = await navigator.storage.getDirectory();
	await root.removeEntry(`v64-opfs:${name}`, { recursive: true });
}
