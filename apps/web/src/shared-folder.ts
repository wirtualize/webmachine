/**
 * The demo's shared folder: a validated path tree that is mirrored into the
 * 9p `MemoryFs` mounted at `/mnt/work` and stored durably in the browser.
 *
 * Storage order is OPFS (`navigator.storage.getDirectory()`) first, then the
 * existing `webmachine-workspace` IndexedDB store, then plain memory. The
 * chosen backend and every degradation are reported on `status`/`notice`;
 * a write that fails to persist still updates the guest-visible tree but
 * returns `persisted: false` so the UI can say so instead of crashing.
 *
 * Paths handed to the backends are canonical absolute paths (`/a/b`). Names
 * that come from the UI (a file's `webkitRelativePath`, a new folder name)
 * must go through `normalizeSharedPath`, which rejects absolute paths,
 * backslashes, empty segments, `.` and `..`. `canonicalSharedPath` validates
 * paths that already use the absolute form.
 *
 * Worker-mode mounts are out of scope: the 9p server runs where the Fs
 * handlers live, and the SDK does not transfer an Fs into a worker. The demo
 * therefore does not mount `/mnt/work` in worker/SMP mode (documented in
 * STATUS.md and ADR-0010).
 *
 * Two tabs of the same origin share one durable folder. Every mutation (a host
 * `write`/`mkdir`/`remove` and each guest→storage mirror task) runs through
 * `SharedFolderSync.exclusive()`: Web Locks serialise it across tabs and an
 * in-page queue keeps this page's tasks in call order. Host mutations reload
 * the stored tree after taking the lock (so a tab that has not seen another
 * tab's file does not shadow it), then apply. Files are whole-file writes:
 * serialised last writer wins for the same path, with no merge. BroadcastChannel
 * presence is reported on `status` but never blocks a second tab from booting.
 */

import { MemoryFs, type MemoryFsChange } from "unkernel";

import {
	SharedFolderLockTimeoutError,
	SharedFolderSync,
	browserSyncEnvironment,
	type CoordinationMode,
	type PresenceMode,
	type SharedFolderRemoteChange,
	type SharedFolderSyncStatus,
	type SyncTimers,
} from "./shared-folder-sync.ts";

export type SharedFolderBackendKind = "opfs" | "indexeddb" | "memory";

export interface SharedFolderEntry {
	name: string;
	kind: "file" | "dir" | "symlink";
	size: number;
}

/** One storage layer. All paths are canonical absolute (`/a/b`). */
export interface SharedFolderBackend {
	readonly kind: SharedFolderBackendKind;
	list(path: string): Promise<SharedFolderEntry[]>;
	read(path: string): Promise<Uint8Array>;
	write(path: string, bytes: Uint8Array): Promise<void>;
	mkdir(path: string): Promise<void>;
	remove(path: string): Promise<void>;
}

export interface SharedFolderStatus {
	backend: SharedFolderBackendKind;
	/** Why this backend was chosen, or what was lost by degrading. */
	notice?: string;
	/** Root files copied out of the old IndexedDB store into OPFS. */
	migrated: number;
	/** `web-locks` when mutations are serialised across tabs, else `none`. */
	coordination: CoordinationMode;
	/** `broadcast` when other tabs are detected, else `none`. */
	presence: PresenceMode;
	/** Tabs using this origin's folder, including this one. */
	tabs: number;
	otherTabs: boolean;
	/** Another tab is inside a serialised mutation right now. */
	peerBusy: boolean;
	/** Local and observed remote mutations since this page opened. */
	revision: number;
	remoteWrites: number;
	lastRemoteWrite?: SharedFolderRemoteChange;
}

export interface SharedFolderWriteResult {
	path: string;
	/** False when the guest-visible tree changed but storage did not. */
	persisted: boolean;
	error?: string;
}

export type SharedFolderNotifier = (message: string) => void;

/** A rejected path/operation, as opposed to a storage failure. */
export class SharedFolderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SharedFolderError";
	}
}

function invalid(message: string): never {
	throw new SharedFolderError(`shared folder: ${message}`);
}

function normalizePath(input: string, allowLeadingSlash: boolean, allowRoot: boolean): string {
	if (typeof input !== "string" || input.length === 0) invalid("empty path");
	if (input.includes("\\")) invalid(`backslashes are not allowed in "${input}"`);
	if (input.includes("\0")) invalid("NUL bytes are not allowed in a path");
	let rest = input;
	if (rest.startsWith("/")) {
		if (!allowLeadingSlash) invalid(`absolute path "${input}" is not allowed`);
		rest = rest.slice(1);
	}
	if (rest === "") {
		if (allowRoot) return "/";
		invalid("empty path");
	}
	const segments = rest.split("/");
	for (const segment of segments) {
		if (segment === "") invalid(`empty path segment in "${input}"`);
		if (segment === "." || segment === "..") invalid(`path traversal segment "${segment}" in "${input}"`);
	}
	return `/${segments.join("/")}`;
}

/**
 * Validate a user-supplied name or relative path and return `/a/b`.
 * Rejects absolute paths, backslashes, empty segments and `..`/`.`.
 */
export function normalizeSharedPath(input: string): string {
	return normalizePath(input, false, false);
}

/** Validate an already-absolute canonical path (`/`, `/a/b`). */
export function canonicalSharedPath(input: string): string {
	if (!input.startsWith("/")) invalid(`"${input}" is not an absolute path`);
	return normalizePath(input, true, true);
}

/**
 * The public folder methods take a path under the shared root: either a
 * relative path (`a/b`, normalised to `/a/b`) or the root itself (`/` or
 * `""`). Any other absolute path is rejected.
 */
export function folderPath(input: string): string {
	if (input === "" || input === "/") return "/";
	return normalizeSharedPath(input);
}

/** Append a validated relative path to a canonical directory. */
export function joinSharedPath(base: string, relative: string): string {
	const directory = canonicalSharedPath(base);
	const child = normalizeSharedPath(relative);
	return directory === "/" ? child : `${directory}${child}`;
}

export function parentSharedPath(path: string): string {
	const canonical = canonicalSharedPath(path);
	if (canonical === "/") return "/";
	const at = canonical.lastIndexOf("/");
	return at <= 0 ? "/" : canonical.slice(0, at);
}

export function sharedPathName(path: string): string {
	const canonical = canonicalSharedPath(path);
	return canonical === "/" ? "/" : canonical.slice(canonical.lastIndexOf("/") + 1);
}

interface RawEntry {
	path: string;
	kind: "file" | "dir";
	size: number;
}

function compareEntries(a: SharedFolderEntry, b: SharedFolderEntry): number {
	if (a.kind === "dir" && b.kind !== "dir") return -1;
	if (a.kind !== "dir" && b.kind === "dir") return 1;
	return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** Direct children of `dir` from a flat path set, synthesising missing dirs. */
function childrenOf(dir: string, entries: Iterable<RawEntry>): SharedFolderEntry[] {
	const prefix = dir === "/" ? "/" : `${dir}/`;
	const children = new Map<string, SharedFolderEntry>();
	for (const entry of entries) {
		if (entry.path === dir || !entry.path.startsWith(prefix)) continue;
		const rest = entry.path.slice(prefix.length);
		if (!rest) continue;
		const slash = rest.indexOf("/");
		const name = slash === -1 ? rest : rest.slice(0, slash);
		if (!name) continue;
		const kind: "file" | "dir" = slash === -1 ? entry.kind : "dir";
		const previous = children.get(name);
		if (previous?.kind === "dir") continue;
		children.set(name, {
			name,
			kind,
			size: kind === "file" && slash === -1 ? entry.size : 0,
		});
	}
	return [...children.values()].sort(compareEntries);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** An in-process backend. Used for explicit degradation and Node tests. */
export class MemoryBackend implements SharedFolderBackend {
	readonly kind = "memory" as const;
	private readonly files = new Map<string, Uint8Array>();
	private readonly dirs = new Set<string>(["/"]);

	async list(path: string): Promise<SharedFolderEntry[]> {
		const directory = canonicalSharedPath(path);
		const entries: RawEntry[] = [
			...[...this.dirs].map((dir): RawEntry => ({ path: dir, kind: "dir", size: 0 })),
			...[...this.files].map(([file, bytes]): RawEntry => ({ path: file, kind: "file", size: bytes.byteLength })),
		];
		return childrenOf(directory, entries);
	}

	async read(path: string): Promise<Uint8Array> {
		const canonical = canonicalSharedPath(path);
		const bytes = this.files.get(canonical);
		if (!bytes) throw new Error(`shared folder: ${canonical} does not exist`);
		return new Uint8Array(bytes);
	}

	async write(path: string, bytes: Uint8Array): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot write to the shared-folder root");
		this.ensureDirs(parentSharedPath(canonical));
		this.files.set(canonical, new Uint8Array(bytes));
	}

	async mkdir(path: string): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (this.files.has(canonical)) invalid(`${canonical} is a file`);
		this.ensureDirs(canonical);
	}

	async remove(path: string): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot remove the shared-folder root");
		this.files.delete(canonical);
		for (const file of [...this.files.keys()]) {
			if (file.startsWith(`${canonical}/`)) this.files.delete(file);
		}
		for (const dir of [...this.dirs]) {
			if (dir === canonical || dir.startsWith(`${canonical}/`)) this.dirs.delete(dir);
		}
	}

	private ensureDirs(path: string): void {
		if (path === "/") return;
		const segments = path.slice(1).split("/");
		let current = "";
		for (const segment of segments) {
			current += `/${segment}`;
			this.dirs.add(current);
		}
	}
}

/* ------------------------------------------------------------------ OPFS */

interface OpfsDirectory extends FileSystemDirectoryHandle {
	entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
}

function opfsRoot(): Promise<FileSystemDirectoryHandle | undefined> {
	if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return Promise.resolve(undefined);
	return navigator.storage.getDirectory();
}

/**
 * OPFS backend. File bytes and the directory tree live in the origin private
 * file system; the tree is real directories, so no side manifest can drift
 * from the files.
 */
export class OpfsBackend implements SharedFolderBackend {
	readonly kind = "opfs" as const;
	private readonly root: OpfsDirectory;

	private constructor(root: OpfsDirectory) {
		this.root = root;
	}

	/** Open and prove writability before promising OPFS persistence. */
	static async open(): Promise<OpfsBackend> {
		const root = await opfsRoot();
		if (!root) throw new Error("navigator.storage.getDirectory() is unavailable");
		const directory = root as OpfsDirectory;
		if (typeof directory.entries !== "function") throw new Error("OPFS directory iteration is unavailable");
		const probeName = ".webmachine-probe";
		try {
			const probe = await directory.getFileHandle(probeName, { create: true });
			const writable = await probe.createWritable();
			await writable.write(new Uint8Array([0x77, 0x6d]));
			await writable.close();
			const file = await probe.getFile();
			if (file.size !== 2) throw new Error("OPFS probe wrote the wrong size");
			await directory.removeEntry(probeName);
		} catch (error) {
			throw new Error(`OPFS is not writable (${errorMessage(error)})`);
		}
		const backend = new OpfsBackend(directory);
		return backend;
	}

	async list(path: string): Promise<SharedFolderEntry[]> {
		const directory = await this.directory(path, false);
		const entries: SharedFolderEntry[] = [];
		for await (const [name, handle] of directory.entries()) {
			if (handle.kind === "directory") {
				entries.push({ name, kind: "dir", size: 0 });
			} else {
				const file = await (handle as FileSystemFileHandle).getFile();
				entries.push({ name, kind: "file", size: file.size });
			}
		}
		return entries.sort(compareEntries);
	}

	async read(path: string): Promise<Uint8Array> {
		const canonical = canonicalSharedPath(path);
		const directory = await this.directory(parentSharedPath(canonical), false);
		const handle = await directory.getFileHandle(sharedPathName(canonical), { create: false });
		return new Uint8Array(await (await handle.getFile()).arrayBuffer());
	}

	async write(path: string, bytes: Uint8Array): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot write to the shared-folder root");
		const directory = await this.directory(parentSharedPath(canonical), true);
		const handle = await directory.getFileHandle(sharedPathName(canonical), { create: true });
		const writable = await handle.createWritable();
		try {
			await writable.write(bytes as Uint8Array<ArrayBuffer>);
		} finally {
			await writable.close();
		}
	}

	async mkdir(path: string): Promise<void> {
		await this.directory(canonicalSharedPath(path), true);
	}

	async remove(path: string): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot remove the shared-folder root");
		const directory = await this.directory(parentSharedPath(canonical), false);
		try {
			await directory.removeEntry(sharedPathName(canonical), { recursive: true });
		} catch (error) {
			// Removing something a guest already removed is not a failure.
			if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
		}
	}

	/** Resolve a directory handle, optionally creating the whole chain. */
	private async directory(path: string, create: boolean): Promise<OpfsDirectory> {
		const canonical = canonicalSharedPath(path);
		let current = this.root;
		if (canonical === "/") return current;
		for (const segment of canonical.slice(1).split("/")) {
			current = await current.getDirectoryHandle(segment, { create }) as OpfsDirectory;
		}
		return current;
	}
}

/* ------------------------------------------------------------- IndexedDB */

const WORKSPACE_DB = "webmachine-workspace";
const WORKSPACE_STORE = "files";
const FILE_PREFIX = "f/";
const DIR_PREFIX = "d/";

interface WorkspaceRecord {
	kind: "file" | "dir";
	bytes?: Uint8Array;
}

let workspaceDb: Promise<IDBDatabase | undefined> | undefined;

function openWorkspaceDb(): Promise<IDBDatabase | undefined> {
	if (workspaceDb) return workspaceDb;
	workspaceDb = new Promise((resolve) => {
		if (typeof indexedDB === "undefined") return resolve(undefined);
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(WORKSPACE_DB, 1);
		} catch {
			return resolve(undefined);
		}
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(WORKSPACE_STORE)) {
				request.result.createObjectStore(WORKSPACE_STORE);
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(undefined);
		request.onblocked = () => resolve(undefined);
	});
	return workspaceDb;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
	});
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
		transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
	});
}

async function readWorkspaceRows(database: IDBDatabase): Promise<Array<[IDBValidKey, unknown]>> {
	const transaction = database.transaction(WORKSPACE_STORE, "readonly");
	const store = transaction.objectStore(WORKSPACE_STORE);
	const [keys, values] = await Promise.all([
		requestToPromise(store.getAllKeys()),
		requestToPromise(store.getAll()),
	]);
	return keys.map((key, index) => [key, values[index]]);
}

function legacyName(key: IDBValidKey): string | undefined {
	if (typeof key !== "string") return undefined;
	if (key.startsWith(FILE_PREFIX) || key.startsWith(DIR_PREFIX)) return undefined;
	return key;
}

/** Root files written by the old root-only workspace store. */
async function readLegacyIdbFiles(): Promise<Array<[string, Uint8Array]>> {
	const database = await openWorkspaceDb();
	if (!database) return [];
	const rows = await readWorkspaceRows(database);
	const files: Array<[string, Uint8Array]> = [];
	for (const [key, value] of rows) {
		const name = legacyName(key);
		if (name !== undefined && value instanceof Uint8Array) files.push([name, value]);
	}
	return files;
}

async function deleteLegacyIdbFiles(names: string[]): Promise<void> {
	if (names.length === 0) return;
	const database = await openWorkspaceDb();
	if (!database) return;
	const transaction = database.transaction(WORKSPACE_STORE, "readwrite");
	const store = transaction.objectStore(WORKSPACE_STORE);
	for (const name of names) store.delete(name);
	await transactionDone(transaction);
}

function recordBytes(value: unknown): Uint8Array | undefined {
	if (value instanceof Uint8Array) return value;
	if (value && typeof value === "object" && "kind" in value) {
		const record = value as WorkspaceRecord;
		if (record.kind === "file" && record.bytes instanceof Uint8Array) return record.bytes;
	}
	return undefined;
}

function rawEntriesFromRows(rows: Array<[IDBValidKey, unknown]>): RawEntry[] {
	const entries: RawEntry[] = [];
	for (const [key, value] of rows) {
		if (typeof key !== "string") continue;
		if (key.startsWith(DIR_PREFIX)) {
			entries.push({ path: `/${key.slice(DIR_PREFIX.length)}`, kind: "dir", size: 0 });
			continue;
		}
		if (key.startsWith(FILE_PREFIX)) {
			const bytes = recordBytes(value);
			if (bytes) entries.push({ path: `/${key.slice(FILE_PREFIX.length)}`, kind: "file", size: bytes.byteLength });
			continue;
		}
		// A bare key is a root file from the root-only store.
		if (value instanceof Uint8Array) entries.push({ path: `/${key}`, kind: "file", size: value.byteLength });
	}
	return entries;
}

/**
 * IndexedDB backend over the existing `webmachine-workspace` store. New
 * entries use `f/<path>` and `d/<path>` keys; bare keys from the old
 * root-only store are migrated (in one transaction) on open and remain
 * readable if that migration cannot commit.
 */
export class IdbBackend implements SharedFolderBackend {
	readonly kind = "indexeddb" as const;
	readonly migrationNotice?: string;
	private readonly database: IDBDatabase;

	private constructor(database: IDBDatabase) {
		this.database = database;
	}

	static async open(): Promise<IdbBackend> {
		const database = await openWorkspaceDb();
		if (!database) throw new Error("IndexedDB is unavailable");
		const backend = new IdbBackend(database);
		try {
			await backend.migrateLegacyRecords();
		} catch (error) {
			// The old records are still in the store and still listed/read below.
			return Object.assign(backend, {
				migrationNotice: `old root files could not be rewritten in place (${errorMessage(error)}); they are still stored`,
			});
		}
		return backend;
	}

	private async migrateLegacyRecords(): Promise<void> {
		const rows = await readWorkspaceRows(this.database);
		const legacy = rows.filter(
			([key, value]) => legacyName(key) !== undefined && value instanceof Uint8Array,
		) as Array<[string, Uint8Array]>;
		if (legacy.length === 0) return;
		const transaction = this.database.transaction(WORKSPACE_STORE, "readwrite");
		const store = transaction.objectStore(WORKSPACE_STORE);
		for (const [name, bytes] of legacy) {
			store.put({ kind: "file", bytes } satisfies WorkspaceRecord, FILE_PREFIX + name);
			store.delete(name);
		}
		await transactionDone(transaction);
	}

	async list(path: string): Promise<SharedFolderEntry[]> {
		const rows = await readWorkspaceRows(this.database);
		return childrenOf(canonicalSharedPath(path), rawEntriesFromRows(rows));
	}

	async read(path: string): Promise<Uint8Array> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") throw new Error("shared folder: / is a directory");
		const name = canonical.slice(1);
		const transaction = this.database.transaction(WORKSPACE_STORE, "readonly");
		const store = transaction.objectStore(WORKSPACE_STORE);
		const records = await Promise.all([
			requestToPromise(store.get(FILE_PREFIX + name)),
			requestToPromise(store.get(name)),
		]);
		for (const record of records) {
			const bytes = recordBytes(record);
			if (bytes) return new Uint8Array(bytes);
		}
		throw new Error(`shared folder: ${canonical} does not exist`);
	}

	async write(path: string, bytes: Uint8Array): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot write to the shared-folder root");
		const name = canonical.slice(1);
		const transaction = this.database.transaction(WORKSPACE_STORE, "readwrite");
		const store = transaction.objectStore(WORKSPACE_STORE);
		store.put({ kind: "file", bytes: new Uint8Array(bytes) } satisfies WorkspaceRecord, FILE_PREFIX + name);
		for (const ancestor of this.ancestors(name)) {
			store.put({ kind: "dir" } satisfies WorkspaceRecord, DIR_PREFIX + ancestor);
		}
		// A root file from the old store must not shadow the new bytes.
		store.delete(name);
		await transactionDone(transaction);
	}

	async mkdir(path: string): Promise<void> {
		const name = canonicalSharedPath(path).slice(1);
		if (!name) return;
		const transaction = this.database.transaction(WORKSPACE_STORE, "readwrite");
		const store = transaction.objectStore(WORKSPACE_STORE);
		for (const directory of [name, ...this.ancestors(name)]) {
			store.put({ kind: "dir" } satisfies WorkspaceRecord, DIR_PREFIX + directory);
		}
		await transactionDone(transaction);
	}

	async remove(path: string): Promise<void> {
		const canonical = canonicalSharedPath(path);
		if (canonical === "/") invalid("cannot remove the shared-folder root");
		const name = canonical.slice(1);
		const rows = await readWorkspaceRows(this.database);
		const doomed: IDBValidKey[] = [];
		for (const [key] of rows) {
			if (typeof key !== "string") continue;
			if (key === name) {
				doomed.push(key);
				continue;
			}
			for (const prefix of [FILE_PREFIX, DIR_PREFIX]) {
				if (key === prefix + name || key.startsWith(`${prefix}${name}/`)) {
					doomed.push(key);
					break;
				}
			}
		}
		if (doomed.length === 0) return;
		const transaction = this.database.transaction(WORKSPACE_STORE, "readwrite");
		const store = transaction.objectStore(WORKSPACE_STORE);
		for (const key of doomed) store.delete(key);
		await transactionDone(transaction);
	}

	private ancestors(name: string): string[] {
		const parts = name.split("/");
		const out: string[] = [];
		for (let index = 1; index < parts.length; index++) out.push(parts.slice(0, index).join("/"));
		return out;
	}
}

/* ---------------------------------------------------------- shared folder */

export interface SharedFolderOptions {
	fs: MemoryFs;
	backend: SharedFolderBackend;
	/** Initial explanation shown in the UI (backend choice, migration, loss). */
	notice?: string;
	migrated?: number;
	notify?: SharedFolderNotifier;
	/** Cross-tab coordinator; without one the folder is single-tab and silent. */
	sync?: SharedFolderSync;
	/** Called whenever `status` changes (tabs, lock activity, remote writes). */
	onStatusChange?: (status: SharedFolderStatus) => void;
	/** Called after another tab's change was queued for reload. */
	onRemoteChange?: (change: SharedFolderRemoteChange) => void;
	/** Base delay for retrying a failed remote refresh; doubles per retry. */
	refreshRetryBaseMs?: number;
	/** Timer implementation used for refresh retries (tests can inject). */
	timers?: SyncTimers;
}

const MAX_REFRESH_ATTEMPTS = 3;
const DEFAULT_REFRESH_RETRY_BASE_MS = 250;

const defaultRefreshTimers: SyncTimers = {
	setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
	clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class SharedFolder {
	readonly fs: MemoryFs;
	readonly backend: SharedFolderBackend;
	readonly status: SharedFolderStatus;
	readonly sync: SharedFolderSync;

	private initialized = false;
	private detach: (() => void) | undefined;
	private chain: Promise<void> = Promise.resolve();
	private initPromise: Promise<SharedFolderStatus> | undefined;
	private lastReport = "";
	private lastReportAt = 0;
	/** Guest paths whose MemoryFs change has not been mirrored yet. */
	private readonly pending = new Map<string, number>();
	/** Paths that changed locally but whose last persist failed. */
	private readonly unpersisted = new Set<string>();
	private refreshQueued = false;
	private refreshDeferred = false;
	private refreshAttempt = 0;
	private retryTimer: unknown;
	private closed = false;
	private readonly pendingRemoteChanges: SharedFolderRemoteChange[] = [];
	private readonly refreshRetryBaseMs: number;
	private readonly timers: SyncTimers;
	private readonly onStatusChange?: (status: SharedFolderStatus) => void;
	private readonly onRemoteChangeCallback?: (change: SharedFolderRemoteChange) => void;

	constructor(options: SharedFolderOptions) {
		this.fs = options.fs;
		this.backend = options.backend;
		this.sync = options.sync ?? new SharedFolderSync({ locks: null, channel: null });
		this.refreshRetryBaseMs = options.refreshRetryBaseMs ?? DEFAULT_REFRESH_RETRY_BASE_MS;
		this.timers = options.timers ?? defaultRefreshTimers;
		this.onStatusChange = options.onStatusChange;
		this.onRemoteChangeCallback = options.onRemoteChange;
		this.status = {
			backend: options.backend.kind,
			...(options.notice ? { notice: options.notice } : {}),
			migrated: options.migrated ?? 0,
			...this.sync.status(),
		};
		this.notify = options.notify;
		const previousStatus = this.sync.onStatus;
		this.sync.onStatus = (snapshot) => {
			this.applySyncStatus(snapshot);
			previousStatus?.(snapshot);
		};
		this.sync.onRemoteChange = (change) => this.onRemoteChange(change);
	}

	private readonly notify?: SharedFolderNotifier;

	/** Load the stored tree into the 9p filesystem and watch guest writes. */
	init(): Promise<SharedFolderStatus> {
		this.initPromise ??= this.doInit();
		return this.initPromise;
	}

	private async doInit(): Promise<SharedFolderStatus> {
		this.sync.start();
		this.applySyncStatus(this.sync.status());
		try {
			await this.restoreFromBackend("/");
		} catch (error) {
			const message = `could not restore the shared folder from ${this.backend.kind}: ${errorMessage(error)}`;
			this.status.notice = [this.status.notice, message].filter(Boolean).join(" · ");
			this.report(message);
		}
		if (!this.initialized) {
			this.detach = this.fs.onChange((change) => this.onGuestChange(change));
			this.initialized = true;
			const changes = this.pendingRemoteChanges.splice(0);
			if (changes.length > 0 && !this.closed) {
				this.report("another tab changed the shared folder; reloading /mnt/work");
				this.scheduleRefresh();
				for (const change of changes) this.onRemoteChangeCallback?.(change);
			}
		}
		return this.status;
	}

	/** Stop mirroring guest writes and leave the presence channel. */
	close(): void {
		this.closed = true;
		this.clearRetryTimer();
		this.pendingRemoteChanges.length = 0;
		this.detach?.();
		this.detach = undefined;
		this.initialized = false;
		this.sync.close();
	}

	/**
	 * Reload the stored tree into the 9p filesystem. Host mutations call this
	 * after taking the cross-tab lock; the UI/test API can call it too. Returns
	 * false when guest changes are still being mirrored (the refresh is then
	 * retried after they drain) so a guest write is never rolled back.
	 */
	async refresh(): Promise<boolean> {
		return this.run(() => this.refreshTree());
	}

	async list(path = "/"): Promise<SharedFolderEntry[]> {
		const canonical = folderPath(path);
		const stat = this.fs.stat(canonical);
		if (!stat) throw new Error(`shared folder: ${canonical} does not exist`);
		if (stat.type !== "dir") throw new Error(`shared folder: ${canonical} is not a directory`);
		const entries: SharedFolderEntry[] = [];
		for (const name of this.fs.list(canonical)) {
			const child = canonical === "/" ? `/${name}` : `${canonical}/${name}`;
			const childStat = this.fs.stat(child);
			if (!childStat) continue;
			entries.push({
				name,
				kind: childStat.type,
				size: childStat.type === "file" ? childStat.size ?? 0 : 0,
			});
		}
		return entries.sort(compareEntries);
	}

	async read(path: string): Promise<Uint8Array> {
		const canonical = folderPath(path);
		const stat = this.fs.stat(canonical);
		if (!stat) throw new Error(`shared folder: ${canonical} does not exist`);
		if (stat.type !== "file") throw new Error(`shared folder: ${canonical} is not a file`);
		return this.fs.readFile(canonical);
	}

	async write(path: string, bytes: Uint8Array): Promise<SharedFolderWriteResult> {
		const canonical = folderPath(path);
		if (canonical === "/") invalid("cannot write to the shared-folder root");
		const copy = new Uint8Array(bytes);
		return this.mutate(canonical, async () => {
			if (this.fs.stat(canonical)?.type === "dir") invalid(`${canonical} is a directory`);
			this.fs.mkdirp(parentSharedPath(canonical));
			this.fs.writeFile(canonical, copy);
			await this.backend.write(canonical, copy);
		});
	}

	async mkdir(path: string): Promise<SharedFolderWriteResult> {
		const canonical = folderPath(path);
		if (canonical === "/") return { path: canonical, persisted: true };
		return this.mutate(canonical, async () => {
			if (this.fs.stat(canonical)?.type === "file") invalid(`${canonical} is a file`);
			this.fs.mkdirp(canonical);
			await this.backend.mkdir(canonical);
		});
	}

	async remove(path: string): Promise<SharedFolderWriteResult> {
		const canonical = folderPath(path);
		if (canonical === "/") invalid("cannot remove the shared-folder root");
		return this.mutate(canonical, async () => {
			this.fs.rm(canonical, { recursive: true, force: true });
			await this.backend.remove(canonical);
		});
	}

	/** Wait for queued persistence work (guest writes are asynchronous). */
	async flush(): Promise<void> {
		for (let turn = 0; turn < 32; turn++) {
			const current = this.chain;
			await current;
			if (current === this.chain) return;
		}
	}

	/**
	 * Apply a host mutation under the cross-tab lock: reload the stored tree
	 * first, then change the 9p tree and persist. A storage failure keeps the
	 * guest-visible change and reports `persisted: false`; a rejected path is
	 * rethrown; a lock timeout is rethrown because nothing was applied.
	 */
	private async mutate(
		path: string,
		operation: () => Promise<void>,
	): Promise<SharedFolderWriteResult> {
		try {
			await this.run(async () => {
				await this.refreshTree();
				await operation();
			});
		} catch (error) {
			if (error instanceof SharedFolderError || error instanceof SharedFolderLockTimeoutError) throw error;
			const message = errorMessage(error);
			this.unpersisted.add(path);
			this.report(`could not save ${path} to ${this.backend.kind}: ${message}`);
			return { path, persisted: false, error: message };
		}
		this.unpersisted.delete(path);
		this.sync.announceChange([path]);
		return { path, persisted: true };
	}

	private run<T>(task: () => Promise<T>): Promise<T> {
		const result = this.chain.then(() => this.sync.exclusive(task));
		this.chain = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	/** Merge the stored tree into the 9p tree. Caller must hold the lock. */
	private async refreshTree(): Promise<boolean> {
		// A guest write is applied to MemoryFs synchronously and mirrored soon
		// after; reloading it from storage before that mirror task would undo it.
		if (this.pending.size > 0) {
			this.refreshDeferred = true;
			return false;
		}
		const tree = new Map<string, { kind: "file" | "dir"; bytes?: Uint8Array }>();
		await this.collectBackendTree("/", tree);
		// A guest change may have landed while storage was being read; applying
		// now would overwrite bytes that MemoryFs has not mirrored yet.
		if (this.pending.size > 0) {
			this.refreshDeferred = true;
			return false;
		}
		for (const [path, entry] of tree) {
			if (entry.kind === "dir") {
				this.fs.mkdirp(path);
				continue;
			}
			if (!entry.bytes) continue;
			const stat = this.fs.stat(path);
			if (stat?.type === "dir") continue;
			if (stat?.type === "file" && sameBytes(this.fs.readFile(path), entry.bytes)) continue;
			this.fs.mkdirp(parentSharedPath(path));
			this.fs.writeFile(path, entry.bytes);
			this.unpersisted.delete(path);
		}
		this.pruneLocalTree("/", tree);
		this.refreshDeferred = false;
		return true;
	}

	private async collectBackendTree(
		directory: string,
		out: Map<string, { kind: "file" | "dir"; bytes?: Uint8Array }>,
	): Promise<void> {
		for (const entry of await this.backend.list(directory)) {
			const path = joinSharedPath(directory, entry.name);
			if (entry.kind === "dir") {
				out.set(path, { kind: "dir" });
				await this.collectBackendTree(path, out);
			} else if (entry.kind === "file") {
				out.set(path, { kind: "file", bytes: await this.backend.read(path) });
			}
			// Symlinks are not persisted (ADR-0010); storage never lists them.
		}
	}

	/**
	 * Drop entries another tab removed from storage. Pending guest changes,
	 * failed local writes and guest symlinks are left alone.
	 */
	private pruneLocalTree(
		directory: string,
		tree: Map<string, { kind: "file" | "dir"; bytes?: Uint8Array }>,
	): void {
		let names: string[];
		try {
			names = this.fs.list(directory);
		} catch {
			return;
		}
		for (const name of names) {
			const path = joinSharedPath(directory, name);
			const stat = this.fs.stat(path);
			if (!stat || stat.type === "symlink") continue;
			if (this.pending.has(path) || this.unpersisted.has(path)) continue;
			const stored = tree.get(path);
			if (!stored) {
				this.fs.rm(path, { recursive: true, force: true });
				continue;
			}
			if (stored.kind === "dir" && stat.type === "dir") this.pruneLocalTree(path, tree);
		}
	}

	/** Queue a coalesced reload after another tab announced a change. */
	private scheduleRefresh(): void {
		if (this.closed) return;
		this.clearRetryTimer();
		this.refreshAttempt = 0;
		this.queueRefresh();
	}

	private queueRefresh(): void {
		if (this.closed || this.refreshQueued) return;
		this.refreshQueued = true;
		void this.run(async () => {
			this.refreshQueued = false;
			if (this.closed) return;
			await this.refreshTree();
		})
			.then(() => {
				this.refreshAttempt = 0;
			})
			.catch((error) => {
				this.refreshQueued = false;
				this.report(
					`could not reload the shared folder from ${this.backend.kind}: ${errorMessage(error)}`,
				);
				if (this.closed || this.refreshQueued) return;
				this.scheduleRefreshRetry();
			});
	}

	private scheduleRefreshRetry(): void {
		if (this.closed || this.refreshQueued) return;
		if (this.refreshAttempt >= MAX_REFRESH_ATTEMPTS - 1) {
			this.refreshAttempt = 0;
			return;
		}
		const delay = this.refreshRetryBaseMs * 2 ** this.refreshAttempt;
		this.refreshAttempt++;
		this.retryTimer = this.timers.setTimeout(() => {
			this.retryTimer = undefined;
			if (this.closed) return;
			this.queueRefresh();
		}, delay);
	}

	private clearRetryTimer(): void {
		if (this.retryTimer === undefined) return;
		this.timers.clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
	}

	private onRemoteChange(change: SharedFolderRemoteChange): void {
		if (this.closed) return;
		if (!this.initialized) {
			for (const pending of this.pendingRemoteChanges) {
				if (pending.tab === change.tab && pending.at === change.at) return;
			}
			this.pendingRemoteChanges.push(change);
			return;
		}
		this.report("another tab changed the shared folder; reloading /mnt/work");
		this.scheduleRefresh();
		this.onRemoteChangeCallback?.(change);
	}

	private applySyncStatus(snapshot: SharedFolderSyncStatus): void {
		Object.assign(this.status, snapshot);
		this.onStatusChange?.(this.status);
	}

	private async restoreFromBackend(directory: string): Promise<void> {
		const entries = await this.backend.list(directory);
		for (const entry of entries) {
			const path = joinSharedPath(directory, entry.name);
			if (entry.kind === "dir") {
				this.fs.mkdirp(path);
				await this.restoreFromBackend(path);
			} else if (entry.kind === "file") {
				const bytes = await this.backend.read(path);
				this.fs.mkdirp(parentSharedPath(path));
				this.fs.writeFile(path, bytes);
			}
		}
	}

	private onGuestChange(change: MemoryFsChange): void {
		if (!this.initialized) return;
		let path: string;
		try {
			path = canonicalSharedPath(change.path);
		} catch {
			return;
		}
		if (change.type === "symlink") {
			this.report("symlinks in the shared folder are not persisted");
			return;
		}
		let to: string | undefined;
		if (change.type === "rename" && change.to) {
			try {
				to = canonicalSharedPath(change.to);
			} catch {
				return;
			}
		}
		const paths = to ? [path, to] : [path];
		for (const touched of paths) this.markPending(touched);
		void this.run(async () => {
			// Deliberately no refreshTree() here: MemoryFs holds the guest's new
			// bytes, so reloading the old stored bytes first would undo the write.
			switch (change.type) {
				case "mkdir":
					await this.backend.mkdir(path);
					break;
				case "remove":
					await this.backend.remove(path);
					break;
				case "rename":
					await this.backend.remove(path);
					if (to) await this.persistTree(to);
					break;
				default:
					await this.persistPath(path);
			}
			for (const touched of paths) this.unpersisted.delete(touched);
			this.sync.announceChange(paths);
		})
			.catch((error) => {
				for (const touched of paths) this.unpersisted.add(touched);
				const message = errorMessage(error);
				this.report(
					`could not mirror a guest change to ${path} into ${this.backend.kind}: ${message}`,
				);
			})
			.finally(() => {
				for (const touched of paths) this.clearPending(touched);
				if (this.pending.size === 0 && this.refreshDeferred) {
					this.refreshDeferred = false;
					this.scheduleRefresh();
				}
			});
	}

	private markPending(path: string): void {
		this.pending.set(path, (this.pending.get(path) ?? 0) + 1);
	}

	private clearPending(path: string): void {
		const count = this.pending.get(path);
		if (!count || count <= 1) this.pending.delete(path);
		else this.pending.set(path, count - 1);
	}

	private async persistPath(path: string): Promise<void> {
		const stat = this.fs.stat(path);
		if (!stat) {
			await this.backend.remove(path);
			return;
		}
		if (stat.type === "file") {
			await this.backend.write(path, this.fs.readFile(path));
		} else if (stat.type === "dir") {
			await this.backend.mkdir(path);
		}
	}

	private async persistTree(path: string): Promise<void> {
		const stat = this.fs.stat(path);
		if (!stat) return;
		if (stat.type === "file") {
			await this.backend.write(path, this.fs.readFile(path));
			return;
		}
		if (stat.type !== "dir") return;
		await this.backend.mkdir(path);
		for (const name of this.fs.list(path)) {
			await this.persistTree(joinSharedPath(path, name));
		}
	}

	private report(message: string): void {
		const now = Date.now();
		if (message === this.lastReport && now - this.lastReportAt < 3000) return;
		this.lastReport = message;
		this.lastReportAt = now;
		this.notify?.(message);
	}
}

export type SharedFolderPreference = "auto" | "opfs" | "indexeddb" | "memory";

export interface OpenSharedFolderOptions {
	fs: MemoryFs;
	preference?: SharedFolderPreference;
	notify?: SharedFolderNotifier;
	/** `none` disables Web Locks for the degraded/no-lock gate (`?shared-sync=none`). */
	coordination?: "auto" | "none";
	/** Inject a coordinator (unit tests, diagnostics). */
	sync?: SharedFolderSync;
	onStatusChange?: (status: SharedFolderStatus) => void;
	onRemoteChange?: (change: SharedFolderRemoteChange) => void;
}

/** Copy the old root-only IndexedDB files into a preferred backend. */
async function migrateLegacyFiles(
	backend: SharedFolderBackend,
): Promise<{ migrated: number; kept: string[] }> {
	const legacy = await readLegacyIdbFiles();
	if (legacy.length === 0) return { migrated: 0, kept: [] };
	const existing = new Map((await backend.list("/")).map((entry) => [entry.name, entry]));
	const migrated: string[] = [];
	const kept: string[] = [];
	for (const [name, bytes] of legacy) {
		let path: string;
		try {
			path = normalizeSharedPath(name);
		} catch {
			continue;
		}
		const rootName = path.slice(1);
		if (rootName.includes("/")) continue;
		const current = existing.get(rootName);
		if (!current) {
			await backend.write(path, bytes);
			existing.set(rootName, { name: rootName, kind: "file", size: bytes.byteLength });
			migrated.push(name);
			continue;
		}
		if (current.kind !== "file") {
			kept.push(name);
			continue;
		}
		// The preferred backend already has this name. Delete the old copy only
		// when the bytes agree; otherwise keep it for the user rather than
		// silently discarding one of two versions.
		const stored = await backend.read(path);
		if (sameBytes(stored, bytes)) migrated.push(name);
		else kept.push(name);
	}
	if (migrated.length > 0) await deleteLegacyIdbFiles(migrated);
	return { migrated: migrated.length, kept };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let index = 0; index < a.byteLength; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}

/**
 * Choose a backend and load the tree into `fs`. Never rejects: an unavailable
 * or unwritable backend degrades to the next one with an explicit notice.
 */
export async function openSharedFolder(options: OpenSharedFolderOptions): Promise<SharedFolder> {
	const preference = options.preference ?? "auto";
	const notices: string[] = [];
	let backend: SharedFolderBackend | undefined;

	if (preference !== "indexeddb" && preference !== "memory") {
		try {
			backend = await OpfsBackend.open();
		} catch (error) {
			notices.push(`OPFS unavailable: ${errorMessage(error)}`);
		}
	}
	if (!backend && preference !== "memory") {
		try {
			backend = await IdbBackend.open();
			const notice = (backend as IdbBackend).migrationNotice;
			if (notice) notices.push(notice);
		} catch (error) {
			notices.push(`IndexedDB unavailable: ${errorMessage(error)}`);
		}
	}
	if (!backend) {
		backend = new MemoryBackend();
		notices.push("no durable storage: the shared folder lives in memory and is lost on reload");
	}

	let migrated = 0;
	if (backend.kind === "opfs") {
		try {
			const result = await migrateLegacyFiles(backend);
			migrated = result.migrated;
			if (migrated > 0) {
				notices.push(
					`migrated ${migrated} file${migrated === 1 ? "" : "s"} from the old IndexedDB store to OPFS`,
				);
			}
			if (result.kept.length > 0) {
				notices.push(
					`kept ${result.kept.length} old IndexedDB file${result.kept.length === 1 ? "" : "s"} that differ from OPFS (${result.kept[0]})`,
				);
			}
		} catch (error) {
			notices.push(`old IndexedDB files were left in place: ${errorMessage(error)}`);
		}
	}

	const sync =
		options.sync ??
		(options.coordination === "none"
			? new SharedFolderSync({
					...browserSyncEnvironment(),
					locks: null,
					warnUnsupported: true,
					...(options.notify ? { notify: options.notify } : {}),
				})
			: SharedFolderSync.fromEnvironment({
					...(options.notify ? { notify: options.notify } : {}),
				}));

	const folder = new SharedFolder({
		fs: options.fs,
		backend,
		...(notices.length > 0 ? { notice: notices.join(" · ") } : {}),
		migrated,
		sync,
		...(options.notify ? { notify: options.notify } : {}),
		...(options.onStatusChange ? { onStatusChange: options.onStatusChange } : {}),
		...(options.onRemoteChange ? { onRemoteChange: options.onRemoteChange } : {}),
	});
	await folder.init();
	return folder;
}
