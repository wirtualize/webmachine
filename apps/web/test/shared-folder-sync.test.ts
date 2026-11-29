import assert from "node:assert/strict";
import test from "node:test";

import {
	SHARED_FOLDER_SYNC_NAME,
	SharedFolderLockTimeoutError,
	SharedFolderSync,
	type BroadcastChannelLike,
	type LockManagerLike,
} from "../src/shared-folder-sync.ts";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Grants immediately but counts concurrent callbacks. */
class CountingLocks implements LockManagerLike {
	active = 0;
	maxActive = 0;

	async request<T>(_name: string, _options: { signal?: AbortSignal } | null, callback: () => Promise<T>): Promise<T> {
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		try {
			return await callback();
		} finally {
			this.active--;
		}
	}
}

/** One shared lock for several coordinators, FIFO, with a release gate. */
class QueueLocks implements LockManagerLike {
	private tail: Promise<void> = Promise.resolve();
	private readonly order: string[] = [];

	async request<T>(_name: string, _options: { signal?: AbortSignal } | null, callback: () => Promise<T>): Promise<T> {
		const previous = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((resolve) => (release = resolve));
		await previous;
		try {
			return await callback();
		} finally {
			release();
		}
	}

	record(label: string): void {
		this.order.push(label);
	}

	liveOrder(): string[] {
		return [...this.order];
	}
}

/** Holds every request until `release()`; rejects an aborting waiter. */
class HeldLocks implements LockManagerLike {
	private held = true;
	private waiters: Array<() => void> = [];

	async request<T>(
		_name: string,
		options: { signal?: AbortSignal } | null,
		callback: () => Promise<T>,
	): Promise<T> {
		if (this.held) {
			await new Promise<void>((resolve, reject) => {
				this.waiters.push(resolve);
				options?.signal?.addEventListener(
					"abort",
					() => reject(new DOMException("Lock request aborted", "AbortError")),
					{ once: true },
				);
			});
		}
		return callback();
	}

	release(): void {
		this.held = false;
		for (const waiter of this.waiters.splice(0)) waiter();
	}
}

class PairedChannel implements BroadcastChannelLike {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	peer?: PairedChannel;
	closed = false;

	postMessage(message: unknown): void {
		if (this.closed) return;
		const copy = JSON.parse(JSON.stringify(message)) as unknown;
		queueMicrotask(() => {
			const peer = this.peer;
			if (!peer?.closed) peer?.onmessage?.({ data: copy });
		});
	}

	close(): void {
		this.closed = true;
	}
}

function pair(): [PairedChannel, PairedChannel] {
	const a = new PairedChannel();
	const b = new PairedChannel();
	a.peer = b;
	b.peer = a;
	return [a, b];
}

test("exclusive serialises this page's tasks in call order", async () => {
	const locks = new CountingLocks();
	const sync = new SharedFolderSync({
		locks,
		channel: null,
		tabId: "one",
		timeoutMs: 1_000,
		heartbeatMs: 0,
	});
	const order: string[] = [];
	const slow = (label: string): Promise<void> =>
		sync.exclusive(async () => {
			order.push(`start ${label}`);
			await tick();
			order.push(`end ${label}`);
		});
	await Promise.all([slow("a"), slow("b"), slow("c")]);
	assert.deepEqual(order, ["start a", "end a", "start b", "end b", "start c", "end c"]);
	assert.equal(locks.maxActive, 1, "only one callback may hold the lock");
	assert.equal(sync.status().coordination, "web-locks");
});

test("two pages sharing one lock manager never enter the callback together", async () => {
	const locks = new QueueLocks();
	const [channelA, channelB] = pair();
	const a = new SharedFolderSync({ locks, channel: channelA, tabId: "a", heartbeatMs: 0, timeoutMs: 1_000 });
	const b = new SharedFolderSync({ locks, channel: channelB, tabId: "b", heartbeatMs: 0, timeoutMs: 1_000 });
	await Promise.allSettled([
		a.exclusive(async () => {
			locks.record("start a");
			await tick();
			locks.record("end a");
		}),
		b.exclusive(async () => {
			locks.record("start b");
			await tick();
			locks.record("end b");
		}),
	]);
	assert.deepEqual(locks.liveOrder(), ["start a", "end a", "start b", "end b"]);
});

test("a held lock aborts the waiter with the documented timeout error", async () => {
	const locks = new HeldLocks();
	const sync = new SharedFolderSync({ locks, channel: null, tabId: "waiting", timeoutMs: 20, heartbeatMs: 0 });
	const ran: string[] = [];
	await assert.rejects(
		() => sync.exclusive(async () => void ran.push("must not run")),
		(error: unknown) => {
			assert.ok(error instanceof SharedFolderLockTimeoutError);
			assert.match(error.message, /another tab kept the folder lock for 20ms; nothing was written/);
			return true;
		},
	);
	assert.deepEqual(ran, []);
	locks.release();
	await sync.exclusive(async () => void ran.push("after release"));
	assert.deepEqual(ran, ["after release"]);
});

test("without Web Locks the task still runs and the fallback is reported once", async () => {
	const messages: string[] = [];
	const sync = new SharedFolderSync({
		locks: null,
		channel: null,
		tabId: "no-locks",
		heartbeatMs: 0,
		warnUnsupported: true,
		notify: (message) => messages.push(message),
	});
	assert.equal(sync.status().coordination, "none");
	assert.equal(sync.status().presence, "none");
	await sync.exclusive(async () => undefined);
	await sync.exclusive(async () => undefined);
	assert.equal(messages.length, 1);
	assert.match(messages[0] ?? "", /coordination: none/);
});

test("broadcast presence reports other tabs, busy mutations and remote writes", async () => {
	const [channelA, channelB] = pair();
	const locks = new QueueLocks();
	const a = new SharedFolderSync({
		locks,
		channel: channelA,
		tabId: "a",
		heartbeatMs: 0,
		timeoutMs: 1_000,
	});
	const events: Array<{ tab: string; paths: string[] }> = [];
	const b = new SharedFolderSync({
		locks,
		channel: channelB,
		tabId: "b",
		heartbeatMs: 0,
		timeoutMs: 1_000,
		onRemoteChange: (change) => events.push({ tab: change.tab, paths: change.paths }),
	});
	a.start();
	b.start();
	await tick();
	assert.equal(b.status().presence, "broadcast");
	assert.equal(b.status().tabs, 2);
	assert.equal(b.status().otherTabs, true);
	assert.equal(b.status().coordination, "web-locks");

	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	let entered!: () => void;
	const started = new Promise<void>((resolve) => (entered = resolve));
	const mutation = a.exclusive(async () => {
		entered();
		await gate;
	});
	await started;
	await tick();
	assert.equal(b.status().peerBusy, true);
	release();
	await mutation;
	await tick();
	assert.equal(b.status().peerBusy, false);

	a.announceChange(["/a.txt"]);
	await tick();
	assert.deepEqual(events, [{ tab: "a", paths: ["/a.txt"] }]);
	assert.equal(b.status().remoteWrites, 1);
	assert.equal(b.status().revision, 1);
	assert.equal(b.status().lastRemoteWrite?.tab, "a");

	a.close();
	await tick();
	assert.equal(b.status().otherTabs, false);
	assert.equal(b.status().tabs, 1);
	b.close();
});

test("a tab that stops beating is pruned after the peer TTL", async () => {
	let now = 1_000;
	const [channelA, channelB] = pair();
	const options = {
		locks: null,
		heartbeatMs: 0,
		peerTtlMs: 100,
		now: () => now,
	};
	const a = new SharedFolderSync({ ...options, channel: channelA, tabId: "a" });
	const b = new SharedFolderSync({ ...options, channel: channelB, tabId: "b" });
	a.start();
	b.start();
	await tick();
	assert.equal(b.status().otherTabs, true);
	now += 101;
	assert.equal(b.status().otherTabs, false);
	assert.equal(b.status().tabs, 1);
	b.close();
});

test("the lock name shared by every tab is the documented constant", () => {
	assert.equal(SHARED_FOLDER_SYNC_NAME, "webmachine-shared-folder");
});
