/**
 * OPFS block backing for `OpfsDisk` (see opfs-disk.ts).
 *
 * OPFS's fast primitive, `FileSystemSyncAccessHandle`, is synchronous and
 * worker-only (on the main thread the method is undefined and `Atomics.wait`
 * throws). v64 runs the emulator on the page's main thread, so this worker owns
 * the handle and serves the disk's callback contract over postMessage:
 *
 * - the disk is a directory of lazily created 16 MiB segment files, so quota is
 *   proportional to the touched range instead of the logical disk size
 *   (`storage.estimate()` counts the full logical size otherwise);
 * - each segment is opened with `createSyncAccessHandle()` and reads/writes use
 *   `handle.read/write(buffer, { at })`, measured at ~10 µs for a random 4 KiB
 *   write versus 2.2 ms for the old 1 MiB IndexedDB read-modify-write;
 * - at most MAX_OPEN_HANDLES segment handles stay open (LRU), and `flush`
 *   batches `handle.flush()` over the dirty ones.
 *
 * Message protocol (both directions carry `id`):
 *   -> { op: "open", name, size } | { op: "get", start, length }
 *      | { op: "set", start, data } | { op: "flush" } | { op: "close" }
 *   <- { id, result } | { id, error }
 */

const SEGMENT_SIZE = 16 * 1024 * 1024;
const MAX_OPEN_HANDLES = 64;

/**
 * `FileSystemSyncAccessHandle` and `createSyncAccessHandle()` are not in the
 * TypeScript DOM lib this package compiles against, so declare the subset the
 * worker uses (the same shapes as the OPFS specification).
 */
interface FileSystemSyncAccessHandle {
	read(buffer: BufferSource, options?: { at?: number }): number;
	write(buffer: BufferSource, options?: { at?: number }): number;
	flush(): void;
	close(): void;
	getSize(): number;
	truncate(size: number): void;
}

declare global {
	interface FileSystemFileHandle {
		createSyncAccessHandle(): Promise<FileSystemSyncAccessHandle>;
	}
}

interface OpenRequest {
	id: number;
	op: "open";
	name: string;
	size: number;
}
interface GetRequest {
	id: number;
	op: "get";
	start: number;
	length: number;
}
interface SetRequest {
	id: number;
	op: "set";
	start: number;
	data: ArrayBuffer;
}
interface PlainRequest {
	id: number;
	op: "flush" | "close";
}
type DiskRequest = OpenRequest | GetRequest | SetRequest | PlainRequest;

interface Reply {
	id: number;
	result?: unknown;
	error?: string;
}

const scope = self as unknown as {
	onmessage: ((event: MessageEvent<DiskRequest>) => void) | null;
	postMessage: (message: Reply, transfer?: Transferable[]) => void;
};

let directory: FileSystemDirectoryHandle | null = null;
let diskSize = 0;
const handles = new Map<number, FileSystemSyncAccessHandle>();
const dirty = new Set<number>();

function segmentName(index: number): string {
	return `seg-${String(index).padStart(6, "0")}.bin`;
}

function segmentCount(): number {
	return Math.ceil(diskSize / SEGMENT_SIZE);
}

async function openHandle(index: number, create: boolean): Promise<FileSystemSyncAccessHandle | null> {
	const cached = handles.get(index);
	if (cached) {
		handles.delete(index);
		handles.set(index, cached);
		return cached;
	}
	if (!directory) throw new Error("opfs worker: disk is not open");
	let file: FileSystemFileHandle;
	try {
		file = await directory.getFileHandle(segmentName(index), { create });
	} catch (error) {
		if (!create && (error as DOMException)?.name === "NotFoundError") return null;
		throw error;
	}
	const handle = await file.createSyncAccessHandle();
	handles.set(index, handle);
	if (!create) {
		// A read of an existing segment: keep it hot, evict the oldest.
		if (handles.size > MAX_OPEN_HANDLES) {
			const oldest = handles.keys().next().value as number;
			if (oldest !== index) {
				handles.get(oldest)?.close();
				handles.delete(oldest);
			}
		}
	} else if (handles.size > MAX_OPEN_HANDLES) {
		const oldest = handles.keys().next().value as number;
		if (oldest !== index) {
			void handles.get(oldest)?.flush();
			handles.get(oldest)?.close();
			handles.delete(oldest);
		}
	}
	return handle;
}

async function open(request: OpenRequest): Promise<void> {
	const root = await navigator.storage.getDirectory();
	directory = await root.getDirectoryHandle(`v64-opfs:${request.name}`, { create: true });
	diskSize = request.size;
}

async function get(request: GetRequest): Promise<Uint8Array> {
	const buffer = new Uint8Array(request.length);
	const first = Math.floor(request.start / SEGMENT_SIZE);
	const last = Math.floor((request.start + request.length - 1) / SEGMENT_SIZE);
	for (let index = first; index <= last; index++) {
		const segmentStart = index * SEGMENT_SIZE;
		const from = Math.max(request.start, segmentStart);
		const to = Math.min(request.start + request.length, segmentStart + SEGMENT_SIZE);
		if (to <= from) continue;
		const handle = await openHandle(index, false);
		if (!handle) continue;
		handle.read(buffer.subarray(from - request.start, to - request.start), { at: from - segmentStart });
	}
	return buffer;
}

async function set(request: SetRequest): Promise<void> {
	const data = new Uint8Array(request.data);
	const first = Math.floor(request.start / SEGMENT_SIZE);
	const last = Math.floor((request.start + data.length - 1) / SEGMENT_SIZE);
	for (let index = first; index <= last; index++) {
		const segmentStart = index * SEGMENT_SIZE;
		const from = Math.max(request.start, segmentStart);
		const to = Math.min(request.start + data.length, segmentStart + SEGMENT_SIZE);
		if (to <= from) continue;
		const handle = await openHandle(index, true);
		if (!handle) throw new Error(`opfs worker: cannot open segment ${index}`);
		handle.write(data.subarray(from - request.start, to - request.start), { at: from - segmentStart });
		dirty.add(index);
	}
}

async function flush(): Promise<void> {
	for (const index of dirty) {
		handles.get(index)?.flush();
	}
	dirty.clear();
}

async function close(): Promise<void> {
	await flush();
	for (const handle of handles.values()) handle.close();
	handles.clear();
	directory = null;
}

/**
 * Handlers are serialised: they await handle opens and IO, so two overlapping
 * messages could otherwise have one LRU eviction close a handle the other is
 * reading. The sync handle calls are microseconds, so a queue costs nothing.
 */
let queue: Promise<unknown> = Promise.resolve();

async function handleRequest(request: DiskRequest): Promise<void> {
	try {
			switch (request.op) {
				case "open":
					await open(request);
					scope.postMessage({ id: request.id, result: { size: diskSize, segments: segmentCount() } });
					return;
				case "get": {
					const buffer = await get(request);
					scope.postMessage({ id: request.id, result: buffer.buffer }, [buffer.buffer]);
					return;
				}
				case "set":
					await set(request);
					scope.postMessage({ id: request.id, result: undefined });
					return;
				case "flush":
					await flush();
					scope.postMessage({ id: request.id, result: undefined });
					return;
				case "close":
					await close();
					scope.postMessage({ id: request.id, result: undefined });
					return;
				default:
					throw new Error(`opfs worker: unknown op ${(request as { op: string }).op}`);
			}
	} catch (error) {
		scope.postMessage({ id: request.id, error: error instanceof Error ? error.message : String(error) });
	}
}

scope.onmessage = (event: MessageEvent<DiskRequest>) => {
	const request = event.data;
	queue = queue.then(() => handleRequest(request)).catch(() => undefined);
};

export {};
