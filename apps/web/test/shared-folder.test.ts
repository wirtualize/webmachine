import assert from "node:assert/strict";
import test from "node:test";

import { MemoryFs } from "unkernel";

import {
	MemoryBackend,
	SharedFolder,
	type SharedFolderEntry,
	canonicalSharedPath,
	joinSharedPath,
	normalizeSharedPath,
	parentSharedPath,
	sharedPathName,
} from "../src/shared-folder.ts";
import { SharedFolderSync, type BroadcastChannelLike, type LockManagerLike } from "../src/shared-folder-sync.ts";

test("normaliseSharedPath accepts relative names and returns /a/b", () => {
	assert.equal(normalizeSharedPath("file.txt"), "/file.txt");
	assert.equal(normalizeSharedPath("dir/file.txt"), "/dir/file.txt");
	assert.equal(normalizeSharedPath("dir/sub/file.txt"), "/dir/sub/file.txt");
	assert.equal(joinSharedPath("/", "dir/file.txt"), "/dir/file.txt");
	assert.equal(joinSharedPath("/a", "b/c"), "/a/b/c");
	assert.equal(parentSharedPath("/a/b/c"), "/a/b");
	assert.equal(parentSharedPath("/a"), "/");
	assert.equal(sharedPathName("/a/b/c"), "c");
});

test("normaliseSharedPath rejects absolute paths, traversal, backslashes and empty segments", () => {
	const rejected = [
		"",
		"/etc/passwd",
		"../escape",
		"dir/../../escape",
		"..",
		".",
		"dir/./file",
		"dir//file",
		"dir/",
		"/",
		"dir\\file",
		"dir/\0file",
	];
	for (const path of rejected) {
		assert.throws(() => normalizeSharedPath(path), /shared folder:/, `expected ${JSON.stringify(path)} to be rejected`);
	}
});

test("canonicalSharedPath accepts the backend's absolute form and still rejects traversal", () => {
	assert.equal(canonicalSharedPath("/"), "/");
	assert.equal(canonicalSharedPath("/a/b"), "/a/b");
	for (const path of ["//a", "/a//b", "/../a", "/a/../b", "/a/", "a/b", "/a\\b"]) {
		assert.throws(() => canonicalSharedPath(path), /shared folder:/, `expected ${JSON.stringify(path)} to be rejected`);
	}
});

test("MemoryBackend stores a nested tree, overwrites and removes recursively", async () => {
	const backend = new MemoryBackend();
	await backend.mkdir("/docs/notes");
	await backend.write("/docs/notes/a.txt", new Uint8Array([1, 2, 3]));
	await backend.write("/root.txt", new TextEncoder().encode("root"));

	const root = await backend.list("/");
	assert.deepEqual(
		root.map((entry) => [entry.name, entry.kind]),
		[
			["docs", "dir"],
			["root.txt", "file"],
		],
	);
	const docs = await backend.list("/docs");
	assert.deepEqual(docs.map((entry) => [entry.name, entry.kind]), [["notes", "dir"]]);
	const notes = await backend.list("/docs/notes");
	assert.deepEqual(notes, [{ name: "a.txt", kind: "file", size: 3 }]);

	await backend.write("/docs/notes/a.txt", new Uint8Array([9]));
	assert.deepEqual([...(await backend.read("/docs/notes/a.txt"))], [9]);

	await backend.remove("/docs");
	assert.deepEqual((await backend.list("/")).map((entry) => entry.name), ["root.txt"]);
	await assert.rejects(async () => backend.read("/docs/notes/a.txt"), /does not exist/);
});

test("SharedFolder mirrors writes into MemoryFs and restores them into a new machine", async () => {
	const backend = new MemoryBackend();
	const fs = new MemoryFs();
	const folder = new SharedFolder({ fs, backend });
	const status = await folder.init();
	assert.equal(status.backend, "memory");

	const result = await folder.write("docs/notes/a.txt", new TextEncoder().encode("hello"));
	assert.deepEqual(result, { path: "/docs/notes/a.txt", persisted: true });
	assert.equal(fs.readText("/docs/notes/a.txt"), "hello");
	assert.deepEqual(await folder.list("docs"), [{ name: "notes", kind: "dir", size: 0 }]);

	// A fresh MemoryFs (a reload) gets the same tree from the backend.
	const reloadedFs = new MemoryFs();
	const reloaded = new SharedFolder({ fs: reloadedFs, backend });
	await reloaded.init();
	assert.equal(reloadedFs.readText("/docs/notes/a.txt"), "hello");
});

test("SharedFolder persists guest-created files from the 9p MemoryFs", async () => {
	const backend = new MemoryBackend();
	const fs = new MemoryFs();
	const folder = new SharedFolder({ fs, backend });
	await folder.init();

	// MemoryFs.create()/write() are the guest path; host writeFile() is silent.
	const file = fs.create("/guest.txt", 0o644);
	file.write(0, new TextEncoder().encode("from guest"));
	await folder.flush();

	assert.equal(new TextDecoder().decode(await backend.read("/guest.txt")), "from guest");
	fs.mkdir("/from-guest", 0o755);
	await folder.flush();
	assert.deepEqual((await backend.list("/")).map((entry) => entry.name), ["from-guest", "guest.txt"]);
});

test("SharedFolder reports a storage failure instead of throwing", async () => {
	class FailingBackend extends MemoryBackend {
		override async write(): Promise<void> {
			throw new Error("QuotaExceededError: the quota has been exceeded");
		}
	}
	const messages: string[] = [];
	const fs = new MemoryFs();
	const folder = new SharedFolder({
		fs,
		backend: new FailingBackend(),
		notify: (message) => messages.push(message),
	});
	await folder.init();

	const result = await folder.write("quota.txt", new Uint8Array([1, 2]));
	assert.equal(result.persisted, false);
	assert.match(result.error ?? "", /QuotaExceededError/);
	// The guest-visible tree still has the file; only durability failed.
	assert.equal(fs.exists("/quota.txt"), true);
	assert.ok(messages.some((message) => message.includes("could not save /quota.txt")));
});

test("SharedFolder rejects traversal before touching the filesystem or storage", async () => {
	const backend = new MemoryBackend();
	const fs = new MemoryFs();
	const folder = new SharedFolder({ fs, backend });
	await folder.init();

	await assert.rejects(async () => folder.write("../escape.txt", new Uint8Array([1])), /traversal/);
	await assert.rejects(async () => folder.write("/abs.txt", new Uint8Array([1])), /absolute/);
	await assert.rejects(async () => folder.mkdir("dir//nested"), /empty path segment/);
	await assert.rejects(async () => folder.write("dir\\file", new Uint8Array([1])), /backslash/);

	assert.deepEqual(fs.list("/"), []);
	assert.deepEqual(await backend.list("/"), []);
});

/** FIFO mutex standing in for one origin-wide Web Locks lock. */
class OriginLocks implements LockManagerLike {
	private tail: Promise<void> = Promise.resolve();

	request<T>(_name: string, _options: { signal?: AbortSignal } | null, callback: () => Promise<T>): Promise<T> {
		const previous = this.tail;
		let release!: () => void;
		this.tail = new Promise<void>((resolve) => (release = resolve));
		return previous.then(async () => {
			try {
				return await callback();
			} finally {
				release();
			}
		});
	}
}

class TestChannel implements BroadcastChannelLike {
	onmessage: ((event: { data: unknown }) => void) | null = null;
	peer?: TestChannel;
	closed = false;

	postMessage(message: unknown): void {
		if (this.closed) return;
		const copy = JSON.parse(JSON.stringify(message)) as unknown;
		queueMicrotask(() => {
			if (!this.peer?.closed) this.peer?.onmessage?.({ data: copy });
		});
	}

	close(): void {
		this.closed = true;
	}
}

function pairedChannels(): [TestChannel, TestChannel] {
	const a = new TestChannel();
	const b = new TestChannel();
	a.peer = b;
	b.peer = a;
	return [a, b];
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

function twoTabs(backend: MemoryBackend): {
	a: SharedFolder;
	b: SharedFolder;
	fsA: MemoryFs;
	fsB: MemoryFs;
} {
	const locks = new OriginLocks();
	const [channelA, channelB] = pairedChannels();
	const fsA = new MemoryFs();
	const fsB = new MemoryFs();
	const a = new SharedFolder({
		fs: fsA,
		backend,
		sync: new SharedFolderSync({ locks, channel: channelA, tabId: "a", heartbeatMs: 0 }),
	});
	const b = new SharedFolder({
		fs: fsB,
		backend,
		sync: new SharedFolderSync({ locks, channel: channelB, tabId: "b", heartbeatMs: 0 }),
	});
	return { a, b, fsA, fsB };
}

test("two tabs writing concurrently keep both files and see each other's tree", async () => {
	const backend = new MemoryBackend();
	const { a, b, fsA, fsB } = twoTabs(backend);
	await a.init();
	await b.init();
	await settle();
	assert.equal(a.status.otherTabs, true);
	assert.equal(b.status.otherTabs, true);

	const encoder = new TextEncoder();
	const [resultA, resultB] = await Promise.all([
		a.write("a.txt", encoder.encode("A")),
		b.write("b.txt", encoder.encode("B")),
	]);
	assert.equal(resultA.persisted, true);
	assert.equal(resultB.persisted, true);
	await a.flush();
	await b.flush();
	await settle();

	assert.deepEqual((await backend.list("/")).map((entry) => entry.name), ["a.txt", "b.txt"]);
	// The write reloaded the stored tree, so neither tab is missing the other's file.
	assert.equal(fsA.readText("/a.txt"), "A");
	assert.equal(fsA.readText("/b.txt"), "B");
	assert.equal(fsB.readText("/a.txt"), "A");
	assert.equal(fsB.readText("/b.txt"), "B");

	a.close();
	b.close();
});

test("a host write reloads files another tab wrote without a broadcast", async () => {
	const backend = new MemoryBackend();
	const { a, b, fsB } = twoTabs(backend);
	await a.init();
	await b.init();
	// Simulate a write that reached storage without a presence message.
	await backend.write("/unseen.txt", new TextEncoder().encode("from another tab"));
	await b.write("later.txt", new TextEncoder().encode("B"));
	assert.equal(fsB.readText("/unseen.txt"), "from another tab");
	assert.equal(fsB.readText("/later.txt"), "B");
	a.close();
	b.close();
});

test("a remote removal is pruned on the next refresh", async () => {
	const backend = new MemoryBackend();
	const { a, b, fsB } = twoTabs(backend);
	await a.init();
	await b.init();
	await a.write("gone.txt", new TextEncoder().encode("x"));
	await a.flush();
	await settle();
	assert.equal(fsB.exists("/gone.txt"), true);

	await a.remove("gone.txt");
	await settle();
	const refreshed = await b.refresh();
	assert.equal(refreshed, true);
	assert.equal(fsB.exists("/gone.txt"), false);
	a.close();
	b.close();
});

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return predicate();
}

test("a remote change announced during init is applied once init completes", async () => {
	let releaseRootList!: () => void;
	const rootListGate = new Promise<void>((resolve) => (releaseRootList = resolve));
	let markRootListStarted!: () => void;
	const rootListStarted = new Promise<void>((resolve) => (markRootListStarted = resolve));

	class DelayedRootListBackend extends MemoryBackend {
		private delayed = false;
		override async list(path: string): Promise<SharedFolderEntry[]> {
			if (path === "/" && !this.delayed) {
				this.delayed = true;
				// Snapshot before pausing so a later write is not picked up by init.
				const entries = await super.list(path);
				markRootListStarted();
				await rootListGate;
				return entries;
			}
			return super.list(path);
		}
	}

	const backend = new DelayedRootListBackend();
	const locks = new OriginLocks();
	const [channelA, channelB] = pairedChannels();
	const fsA = new MemoryFs();
	const remoteChanges: string[] = [];
	const folder = new SharedFolder({
		fs: fsA,
		backend,
		onRemoteChange: (change) => remoteChanges.push(change.tab),
		sync: new SharedFolderSync({ locks, channel: channelA, tabId: "a", heartbeatMs: 0 }),
	});
	const writer = new SharedFolderSync({ locks, channel: channelB, tabId: "writer", heartbeatMs: 0 });
	writer.start();

	const initialized = folder.init();
	await rootListStarted;
	await backend.write("/late.txt", new TextEncoder().encode("written during init"));
	writer.announceChange(["/late.txt"]);
	// Let the broadcast arrive while init is still waiting on the root list.
	await settle();
	assert.equal(fsA.exists("/late.txt"), false);
	releaseRootList();
	await initialized;

	const converged = await waitFor(() => fsA.exists("/late.txt"));
	assert.equal(converged, true);
	assert.equal(fsA.readText("/late.txt"), "written during init");
	assert.deepEqual(remoteChanges, ["writer"]);
	writer.close();
	folder.close();
});

test("a failed remote refresh is retried with backoff and reports the failure", async () => {
	class FlakyBackend extends MemoryBackend {
		failNextList = false;
		override async list(path: string): Promise<SharedFolderEntry[]> {
			if (path === "/" && this.failNextList) {
				this.failNextList = false;
				throw new Error("transient backend read error");
			}
			return super.list(path);
		}
	}

	const backend = new FlakyBackend();
	const locks = new OriginLocks();
	const [channelA, channelB] = pairedChannels();
	const fs = new MemoryFs();
	const messages: string[] = [];
	const folder = new SharedFolder({
		fs,
		backend,
		notify: (message) => messages.push(message),
		refreshRetryBaseMs: 5,
		sync: new SharedFolderSync({ locks, channel: channelA, tabId: "a", heartbeatMs: 0 }),
	});
	await folder.init();
	const writer = new SharedFolderSync({ locks, channel: channelB, tabId: "writer", heartbeatMs: 0 });
	writer.start();

	await backend.write("/remote.txt", new TextEncoder().encode("arrived"));
	backend.failNextList = true;
	writer.announceChange(["/remote.txt"]);

	const converged = await waitFor(() => fs.exists("/remote.txt"));
	assert.equal(converged, true);
	assert.equal(fs.readText("/remote.txt"), "arrived");
	assert.ok(
		messages.some(
			(message) =>
				message.includes("could not reload the shared folder") &&
				message.includes("transient backend read error"),
		),
		`expected a reload failure report, got ${JSON.stringify(messages)}`,
	);
	writer.close();
	folder.close();
});
