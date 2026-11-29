/**
 * Cross-tab coordination for the durable shared folder (ADR-0010).
 *
 * Mutations are serialised across tabs with the Web Locks API on a fixed
 * origin-wide name. `exclusive()` also keeps an in-page queue so callers run
 * in call order and only one task per page competes for the cross-tab lock.
 *
 * Presence is best-effort: a `BroadcastChannel` tells the page that another
 * tab has the folder open, which tab is inside a mutation, and which paths
 * changed. It is informational, never a hard lock: a second tab must still
 * boot while the first one is busy.
 *
 * Both APIs are injected so the coordination rules can be tested with fake
 * locks and paired fake channels (apps/web/test/shared-folder-sync.test.ts).
 * The module deliberately has no dependency on the DOM beyond optional
 * feature detection in `fromEnvironment()`.
 */

/** Fixed origin-wide lock/channel name; the Playwright two-tab test uses it. */
export const SHARED_FOLDER_SYNC_NAME = "webmachine-shared-folder";

export type CoordinationMode = "web-locks" | "none";
export type PresenceMode = "broadcast" | "none";

/** The subset of `navigator.locks` this module needs. */
export interface LockManagerLike {
	request<T>(
		name: string,
		options: { signal?: AbortSignal } | null,
		callback: (lock: unknown) => Promise<T>,
	): Promise<T>;
}

/** The subset of `BroadcastChannel` this module needs. */
export interface BroadcastChannelLike {
	postMessage(message: unknown): void;
	close(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
}

export interface SyncTimers {
	setTimeout(callback: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
	setInterval?(callback: () => void, ms: number): unknown;
	clearInterval?(handle: unknown): void;
}

export interface SharedFolderRemoteChange {
	tab: string;
	paths: string[];
	at: number;
}

export interface SharedFolderSyncStatus {
	coordination: CoordinationMode;
	presence: PresenceMode;
	/** Tabs using the folder on this origin, including this one. */
	tabs: number;
	otherTabs: boolean;
	/** Another tab is inside a serialised mutation right now. */
	peerBusy: boolean;
	/** Local mutations plus observed remote mutations since this page opened. */
	revision: number;
	remoteWrites: number;
	lastRemoteWrite?: SharedFolderRemoteChange;
}

export interface SharedFolderSyncOptions {
	locks?: LockManagerLike | null;
	channel?: BroadcastChannelLike | null;
	name?: string;
	tabId?: string;
	/** How long a mutation waits for another tab before failing. 0 disables. */
	timeoutMs?: number;
	/** Presence heartbeat/prune period. 0 disables the timer in tests. */
	heartbeatMs?: number;
	/** A tab that has not sent a beat for this long is considered gone. */
	peerTtlMs?: number;
	now?: () => number;
	timers?: SyncTimers;
	/** Warn once when this page mutates without Web Locks. */
	warnUnsupported?: boolean;
	notify?: (message: string) => void;
	onStatus?: (status: SharedFolderSyncStatus) => void;
	onRemoteChange?: (change: SharedFolderRemoteChange) => void;
}

/** The documented failure when another tab keeps the lock too long. */
export class SharedFolderLockTimeoutError extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		const waited = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
		super(`shared folder: another tab kept the folder lock for ${waited}; nothing was written`);
		this.name = "SharedFolderLockTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 4_000;
const DEFAULT_PEER_TTL_MS = 12_000;

const defaultTimers: SyncTimers = {
	setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
	clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
	setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
	clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

type SyncMessage =
	| { type: "hello"; tab: string; at: number }
	| { type: "beat"; tab: string; at: number }
	| { type: "bye"; tab: string; at: number }
	| { type: "busy"; tab: string; request: string; at: number }
	| { type: "idle"; tab: string; request: string; at: number }
	| { type: "changed"; tab: string; paths: string[]; at: number };

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function syncMessage(value: unknown): SyncMessage | undefined {
	const record = recordOf(value);
	if (!record || typeof record.type !== "string" || typeof record.tab !== "string") return undefined;
	if (record.tab === "") return undefined;
	const at = typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0;
	switch (record.type) {
		case "hello":
		case "beat":
		case "bye":
			return { type: record.type, tab: record.tab, at };
		case "busy":
		case "idle":
			if (typeof record.request !== "string" || record.request === "") return undefined;
			return { type: record.type, tab: record.tab, request: record.request, at };
		case "changed": {
			const paths = Array.isArray(record.paths)
				? record.paths.filter((path): path is string => typeof path === "string" && path.startsWith("/"))
				: [];
			if (paths.length === 0) return undefined;
			return { type: "changed", tab: record.tab, paths, at };
		}
		default:
			return undefined;
	}
}

let sequence = 0;

/** Feature-detect the browser APIs. Absent APIs are reported, never assumed. */
export function browserSyncEnvironment(
	name = SHARED_FOLDER_SYNC_NAME,
): { locks: LockManagerLike | null; channel: BroadcastChannelLike | null } {
	let locks: LockManagerLike | null = null;
	if (typeof navigator !== "undefined" && navigator.locks && typeof navigator.locks.request === "function") {
		locks = navigator.locks as unknown as LockManagerLike;
	}
	let channel: BroadcastChannelLike | null = null;
	if (typeof BroadcastChannel !== "undefined") {
		try {
			channel = new BroadcastChannel(name) as unknown as BroadcastChannelLike;
		} catch {
			channel = null;
		}
	}
	return { locks, channel };
}

export class SharedFolderSync {
	readonly coordination: CoordinationMode;
	readonly presence: PresenceMode;
	readonly name: string;
	readonly tabId: string;
	onStatus?: (status: SharedFolderSyncStatus) => void;
	onRemoteChange?: (change: SharedFolderRemoteChange) => void;

	private readonly locks: LockManagerLike | null;
	private readonly channel: BroadcastChannelLike | null;
	private readonly timeoutMs: number;
	private readonly heartbeatMs: number;
	private readonly peerTtlMs: number;
	private readonly now: () => number;
	private readonly timers: SyncTimers;
	private readonly warnUnsupported: boolean;
	private readonly notify?: (message: string) => void;

	private readonly peers = new Map<string, number>();
	private readonly busy = new Map<string, { tab: string; at: number }>();
	private chain: Promise<void> = Promise.resolve();
	private started = false;
	private heartbeat: unknown;
	private requestSeq = 0;
	private warned = false;
	private revision = 0;
	private remoteWrites = 0;
	private lastRemoteWrite?: SharedFolderRemoteChange;

	constructor(options: SharedFolderSyncOptions = {}) {
		this.name = options.name ?? SHARED_FOLDER_SYNC_NAME;
		this.locks = options.locks ?? null;
		this.channel = options.channel ?? null;
		this.tabId = options.tabId ?? `wm-${(++sequence).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
		this.peerTtlMs = options.peerTtlMs ?? DEFAULT_PEER_TTL_MS;
		this.now = options.now ?? (() => Date.now());
		this.timers = options.timers ?? defaultTimers;
		this.warnUnsupported = options.warnUnsupported ?? false;
		this.notify = options.notify;
		this.onStatus = options.onStatus;
		this.onRemoteChange = options.onRemoteChange;
		this.coordination = this.locks ? "web-locks" : "none";
		this.presence = this.channel ? "broadcast" : "none";
	}

	/** Build a coordinator from the real browser APIs (no-op outside a browser). */
	static fromEnvironment(options: SharedFolderSyncOptions = {}): SharedFolderSync {
		const { locks, channel } = browserSyncEnvironment(options.name ?? SHARED_FOLDER_SYNC_NAME);
		return new SharedFolderSync({
			...options,
			locks,
			channel,
			// A browser without Web Locks must say so; Node has no navigator and
			// is expected to run without coordination.
			warnUnsupported: options.warnUnsupported ?? typeof navigator !== "undefined",
		});
	}

	/** Announce this tab and start listening for peers. */
	start(): void {
		if (this.started) return;
		this.started = true;
		if (!this.channel) return;
		this.channel.onmessage = (event) => this.receive(event.data);
		this.post({ type: "hello", tab: this.tabId, at: this.now() });
		const setInterval = this.timers.setInterval;
		if (this.heartbeatMs > 0 && setInterval) {
			this.heartbeat = setInterval(() => this.beat(), this.heartbeatMs);
		}
		this.emitStatus();
	}

	close(): void {
		if (this.heartbeat !== undefined) {
			this.timers.clearInterval?.(this.heartbeat);
			this.heartbeat = undefined;
		}
		if (this.channel) {
			this.post({ type: "bye", tab: this.tabId, at: this.now() });
			this.channel.onmessage = null;
			this.channel.close();
		}
		this.started = false;
		this.peers.clear();
		this.busy.clear();
		this.emitStatus();
	}

	status(): SharedFolderSyncStatus {
		this.prune();
		return this.snapshot();
	}

	/**
	 * Run `task` while holding the cross-tab lock. Tasks on this page queue in
	 * call order; the lock is released before the next task starts. A task that
	 * cannot get the lock within `timeoutMs` fails with
	 * `SharedFolderLockTimeoutError` and must not have changed anything.
	 */
	exclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = this.chain.then(() => this.acquire(task));
		this.chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Resolves when all queued tasks on this page have finished. */
	idle(): Promise<void> {
		return this.chain;
	}

	/** Record a committed local mutation and tell other tabs. */
	announceChange(paths: string[]): void {
		if (paths.length === 0) return;
		this.revision++;
		this.post({ type: "changed", tab: this.tabId, paths: [...paths], at: this.now() });
		this.emitStatus();
	}

	private async acquire<T>(task: () => Promise<T>): Promise<T> {
		if (!this.locks) {
			this.warnOnce();
			return task();
		}
		const controller = new AbortController();
		let timedOut = false;
		const timer =
			this.timeoutMs > 0
				? this.timers.setTimeout(() => {
						timedOut = true;
						controller.abort();
					}, this.timeoutMs)
				: undefined;
		try {
			return await this.locks.request(this.name, { signal: controller.signal }, async () => {
				if (timer !== undefined) {
					this.timers.clearTimeout(timer);
				}
				const request = `${this.tabId}:${++this.requestSeq}`;
				this.post({ type: "busy", tab: this.tabId, request, at: this.now() });
				try {
					return await task();
				} finally {
					this.post({ type: "idle", tab: this.tabId, request, at: this.now() });
				}
			});
		} catch (error) {
			if (timedOut) throw new SharedFolderLockTimeoutError(this.timeoutMs);
			throw error;
		} finally {
			if (timer !== undefined) {
				this.timers.clearTimeout(timer);
			}
		}
	}

	private warnOnce(): void {
		if (!this.warnUnsupported || this.warned) return;
		this.warned = true;
		this.notify?.(
			"shared folder: this browser has no Web Locks, so tabs are not serialised (coordination: none); keep one tab open while writing",
		);
	}

	private post(message: SyncMessage): void {
		try {
			this.channel?.postMessage(message);
		} catch {
			// A closed channel must not break a write; presence is best-effort.
		}
	}

	private beat(): void {
		this.prune();
		this.post({ type: "beat", tab: this.tabId, at: this.now() });
		this.emitStatus();
	}

	private receive(value: unknown): void {
		const message = syncMessage(value);
		if (!message || message.tab === this.tabId) return;
		const at = this.now();
		switch (message.type) {
			case "hello":
				this.peers.set(message.tab, at);
				// Answer so the new tab learns about existing peers immediately.
				this.post({ type: "beat", tab: this.tabId, at });
				break;
			case "beat":
				this.peers.set(message.tab, at);
				break;
			case "bye":
				this.peers.delete(message.tab);
				for (const [request, holder] of this.busy) {
					if (holder.tab === message.tab) this.busy.delete(request);
				}
				break;
			case "busy":
				this.peers.set(message.tab, at);
				this.busy.set(message.request, { tab: message.tab, at });
				break;
			case "idle":
				this.peers.set(message.tab, at);
				this.busy.delete(message.request);
				break;
			case "changed": {
				this.peers.set(message.tab, at);
				const change = { tab: message.tab, paths: message.paths, at };
				this.revision++;
				this.remoteWrites++;
				this.lastRemoteWrite = change;
				this.onRemoteChange?.(change);
				break;
			}
		}
		this.emitStatus();
	}

	private prune(): void {
		if (this.peerTtlMs <= 0) return;
		const cutoff = this.now() - this.peerTtlMs;
		for (const [tab, seen] of this.peers) {
			if (seen < cutoff) this.peers.delete(tab);
		}
		for (const [request, holder] of this.busy) {
			if (holder.at < cutoff) this.busy.delete(request);
		}
	}

	private snapshot(): SharedFolderSyncStatus {
		const otherTabs = this.peers.size > 0;
		return {
			coordination: this.coordination,
			presence: this.presence,
			tabs: this.peers.size + 1,
			otherTabs,
			peerBusy: this.busy.size > 0,
			revision: this.revision,
			remoteWrites: this.remoteWrites,
			...(this.lastRemoteWrite ? { lastRemoteWrite: { ...this.lastRemoteWrite, paths: [...this.lastRemoteWrite.paths] } } : {}),
		};
	}

	private emitStatus(): void {
		this.onStatus?.(this.snapshot());
	}
}
