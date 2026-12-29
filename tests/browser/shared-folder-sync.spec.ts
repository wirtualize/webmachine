import { expect, test, type Page } from "@playwright/test";

/**
 * Two tabs of one origin share the durable shared folder. This gate proves the
 * Web Locks serialisation, the reload-before-write rule and the BroadcastChannel
 * presence notice with two real pages in one browser context (one Chromium).
 */

const LOCK_NAME = "webmachine-shared-folder";

interface TabFolder {
	backend: "opfs" | "indexeddb" | "memory";
	coordination: "web-locks" | "none";
	presence: "broadcast" | "none";
	tabs: number;
	otherTabs: boolean;
	peerBusy: boolean;
	status?: { remoteWrites?: number; revision?: number; lastRemoteWrite?: { tab: string; paths: string[] } };
	list(path?: string): Promise<Array<{ name: string; kind: string; size: number }>>;
	write(path: string, bytes: Uint8Array): Promise<{ path: string; persisted: boolean; error?: string }>;
	refresh(): Promise<boolean>;
	flush(): Promise<void>;
}

interface TabMachine {
	state: string;
	exec(
		file: string,
		args?: string[],
		opts?: Record<string, unknown>,
	): Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
}

interface TabWindow extends Window {
	__webmachine?: {
		machine: TabMachine;
		workFs: { list(path?: string): string[]; readText(path: string): string; readFile(path: string): Uint8Array };
		sharedFolder?: TabFolder;
	};
	__wmLockHold?: { held: boolean; release: () => void; done: Promise<unknown> };
	__wmQueuedWrite?: {
		startedAt: number;
		done: Promise<{ result: { persisted: boolean; error?: string }; elapsedMs: number }>;
	};
}

async function waitForRunning(page: Page): Promise<void> {
	await page.waitForFunction(() => (window as TabWindow).__webmachine?.machine.state === "running", undefined, {
		timeout: 120_000,
	});
}

async function openFolder(page: Page): Promise<void> {
	await page.getByRole("button", { name: "shared files" }).click();
	await expect.poll(() => page.evaluate(() => Boolean((window as TabWindow).__webmachine?.sharedFolder))).toBe(true);
	await expect(page.getByTestId("files-backend")).not.toHaveAttribute("data-backend", "pending");
}

async function rootNames(page: Page): Promise<string[]> {
	return page.evaluate(() => (window as TabWindow).__webmachine!.workFs.list("/").slice().sort());
}

test("two tabs upload concurrently, keep both files, and report each other", async ({ page, context }) => {
	const pageErrors: string[] = [];
	const watch = (target: Page): void => {
		target.on("pageerror", (error) => pageErrors.push(error.message));
	};
	watch(page);
	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);
	await openFolder(page);

	const second = await context.newPage();
	watch(second);
	await second.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(second);
	await openFolder(second);

	// Both pages see the same origin-wide lock and each other's presence.
	// The default backend follows the engine's actual OPFS capability: probe
	// the same write path the app uses instead of assuming a browser name.
	// WebKit/WPE 27.2 exposes getDirectory() but every OPFS operation fails
	// with UnknownError, so it must report IndexedDB here.
	const opfsWritable = await page.evaluate(async () => {
		if (typeof navigator.storage?.getDirectory !== "function") return false;
		try {
			const root = await navigator.storage.getDirectory();
			const probe = await root.getFileHandle(".wm-test-probe", { create: true });
			const writable = await probe.createWritable();
			await writable.write(new Uint8Array([0x77, 0x6d]));
			await writable.close();
			const ok = (await probe.getFile()).size === 2;
			await root.removeEntry(".wm-test-probe");
			return ok;
		} catch {
			return false;
		}
	});
	const backend = await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.backend);
	expect(backend).toBe(opfsWritable ? "opfs" : "indexeddb");
	await expect(page.getByTestId("files-backend")).toHaveText(backend);
	if (!opfsWritable) {
		await expect(page.getByTestId("files-backend")).toHaveAttribute("title", /OPFS unavailable/);
	}
	const coordination = await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.coordination);
	expect(coordination).toBe("web-locks");
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.presence)).toBe("broadcast");
	await expect
		.poll(() => second.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.tabs))
		.toBeGreaterThan(1);
	await expect
		.poll(() => second.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.otherTabs))
		.toBe(true);
	await expect(second.getByTestId("files-coordination")).toContainText("another tab");
	await expect(second.locator("#status-files")).toContainText("2 tabs");

	// A uploads a.txt while B uploads b.txt.
	await Promise.all([
		page.setInputFiles("#file-input", {
			name: "a.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("from-a\n"),
		}),
		second.setInputFiles("#file-input", {
			name: "b.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("from-b\n"),
		}),
	]);

	// Storage, the 9p tree and the panel converge in both tabs.
	for (const target of [page, second]) {
		await expect.poll(() => rootNames(target), { timeout: 30_000 }).toEqual(["a.txt", "b.txt"]);
		await expect(target.locator('[data-testid="file-row"][data-name="a.txt"]')).toBeVisible();
		await expect(target.locator('[data-testid="file-row"][data-name="b.txt"]')).toBeVisible();
	}
	for (const target of [page, second]) {
		const contents = await target.evaluate(async () => {
			const machine = (window as TabWindow).__webmachine!.machine;
			return {
				a: (await machine.exec("cat", ["/mnt/work/a.txt"])).stdout,
				b: (await machine.exec("cat", ["/mnt/work/b.txt"])).stdout,
			};
		});
		expect(contents).toEqual({ a: "from-a\n", b: "from-b\n" });
	}

	// B recorded the remote write honestly instead of clobbering it.
	const status = await second.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.status);
	expect(status?.remoteWrites).toBeGreaterThanOrEqual(1);

	expect(pageErrors).toEqual([]);
	await second.close();
});

test("a write queues behind another tab's held lock and still completes", async ({ page, context }) => {
	const pageErrors: string[] = [];
	const watch = (target: Page): void => {
		target.on("pageerror", (error) => pageErrors.push(error.message));
	};
	watch(page);
	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);
	await openFolder(page);

	const second = await context.newPage();
	watch(second);
	await second.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(second);
	await openFolder(second);
	await expect
		.poll(() => second.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.otherTabs))
		.toBe(true);

	// Page A holds the origin-wide lock for a moment, outside the app.
	await page.evaluate((lockName) => {
		const state: TabWindow["__wmLockHold"] = { held: false, release: () => undefined, done: Promise.resolve() };
		(window as TabWindow).__wmLockHold = state;
		const gate = new Promise<void>((resolve) => {
			state.release = resolve;
		});
		state.done = navigator.locks.request(lockName, async () => {
			state.held = true;
			await gate;
		});
	}, LOCK_NAME);
	await expect.poll(() => page.evaluate(() => (window as TabWindow).__wmLockHold?.held)).toBe(true);

	// Start B's write without awaiting it: it must queue on A's held lock.
	await second.evaluate(() => {
		const win = window as TabWindow;
		const folder = win.__webmachine!.sharedFolder!;
		const startedAt = performance.now();
		win.__wmQueuedWrite = {
			startedAt,
			done: (async () => {
				const result = await folder.write("queued.txt", new TextEncoder().encode("queued\n"));
				await folder.flush();
				return { result, elapsedMs: performance.now() - startedAt };
			})(),
		};
	});
	await second.waitForTimeout(400);
	const stillWaiting = await second.evaluate(() => (window as TabWindow).__webmachine!.workFs.list("/"));
	expect(stillWaiting).not.toContain("queued.txt");

	await page.evaluate(async () => {
		const state = (window as TabWindow).__wmLockHold!;
		state.release();
		await state.done;
	});
	const queued = await second.evaluate(() => (window as TabWindow).__wmQueuedWrite!.done);
	expect(queued.result.persisted).toBe(true);
	expect(queued.elapsedMs).toBeGreaterThan(400);
	// A learns of B's write from a broadcast and then reloads storage, so its
	// view follows B's completed write rather than coinciding with it.
	await expect
		.poll(() =>
			page.evaluate(() => {
				const { workFs } = (window as TabWindow).__webmachine!;
				return workFs.list("/").includes("queued.txt") ? workFs.readText("/queued.txt") : undefined;
			}),
		)
		.toBe("queued\n");
	expect(pageErrors).toEqual([]);
	await second.close();
});

test("reports coordination none and warns once when Web Locks are disabled", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	await page.goto("/?distro=none&persist=0&shared-sync=none");
	await waitForRunning(page);
	await openFolder(page);

	const coordination = await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.coordination);
	expect(coordination).toBe("none");
	const result = await page.evaluate(async () => {
		const folder = (window as TabWindow).__webmachine!.sharedFolder!;
		const written = await folder.write("solo.txt", new TextEncoder().encode("solo\n"));
		await folder.flush();
		return written;
	});
	expect(result.persisted).toBe(true);
	await expect(page.locator("#toast")).toContainText("coordination: none");
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.workFs.readText("/solo.txt"))).toBe("solo\n");
	expect(pageErrors).toEqual([]);
});

test("folder upload keeps the engine's webkitRelativePath tree", async ({ page }, testInfo) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);
	await openFolder(page);

	// Every engine honours the attribute on the hidden picker (Firefox and
	// WebKit ship it as `webkitdirectory`); the app relies on
	// `File.webkitRelativePath` to rebuild the tree.
	expect(await page.evaluate(() => document.querySelector<HTMLInputElement>("#folder-input")!.webkitdirectory)).toBe(
		true,
	);

	// Playwright's setInputFiles does not populate a directory input on Linux
	// (all three engines end with an empty FileList), so drive the same shape
	// the picker produces: files carrying `webkitRelativePath`. The attribute
	// check above is what proves the engine accepts a folder selection.
	testInfo.annotations.push({
		type: "folder-picker",
		description: "native directory picker not populateable by Playwright; FileList with webkitRelativePath injected",
	});
	const directory = "/sample";
	await page.evaluate(() => {
		const input = document.querySelector<HTMLInputElement>("#folder-input")!;
		const file = (name: string, relative: string, text: string): File => {
			const created = new File([text], name, { type: "text/plain" });
			Object.defineProperty(created, "webkitRelativePath", { value: relative });
			return created;
		};
		// The change handler only iterates the list, so a File[] with the same
		// shape as a picker FileList is enough here.
		Object.defineProperty(input, "files", {
			configurable: true,
			value: [file("top.txt", "sample/top.txt", "top\n"), file("nested.txt", "sample/sub/nested.txt", "nested\n")],
		});
		input.dispatchEvent(new Event("change", { bubbles: true }));
	});

	await expect.poll(() => rootNames(page), { timeout: 30_000 }).toContain(directory.slice(1));
	// The change handler uploads asynchronously; the root appears once the
	// first file lands, so poll for the nested directory instead of assuming
	// both files finished in order.
	await expect
		.poll(
			() => page.evaluate((dir) => (window as TabWindow).__webmachine!.workFs.list(dir).sort(), directory),
			{ timeout: 30_000 },
		)
		.toEqual(["sub", "top.txt"]);
	await expect
		.poll(
			() => page.evaluate((dir) => (window as TabWindow).__webmachine!.workFs.list(dir).sort(), `${directory}/sub`),
			{ timeout: 30_000 },
		)
		.toEqual(["nested.txt"]);
	const contents = await page.evaluate(async (dir) => {
		const machine = (window as TabWindow).__webmachine!.machine;
		return {
			top: (await machine.exec("cat", [`/mnt/work${dir}/top.txt`])).stdout,
			nested: (await machine.exec("cat", [`/mnt/work${dir}/sub/nested.txt`])).stdout,
		};
	}, directory);
	expect(contents).toEqual({ top: "top\n", nested: "nested\n" });

	expect(pageErrors).toEqual([]);
});

test("IndexedDB keeps the folder durable across a reload when OPFS is not selected", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));

	await page.goto("/?distro=none&persist=0&mem=128&shared=indexeddb");
	await waitForRunning(page);
	await openFolder(page);
	await expect(page.getByTestId("files-backend")).toHaveText("indexeddb");
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.backend)).toBe("indexeddb");

	await page.setInputFiles("#file-input", {
		name: "idb.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("idb-durable\n"),
	});
	await expect.poll(() => rootNames(page), { timeout: 30_000 }).toContain("idb.txt");
	await expect
		.poll(() => page.evaluate(() => (window as TabWindow).__webmachine!.workFs.readText("/idb.txt")))
		.toBe("idb-durable\n");

	await page.reload();
	await waitForRunning(page);
	await openFolder(page);
	await expect(page.getByTestId("files-backend")).toHaveText("indexeddb");
	await expect.poll(() => rootNames(page), { timeout: 30_000 }).toContain("idb.txt");
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.workFs.readText("/idb.txt"))).toBe(
		"idb-durable\n",
	);
	expect(pageErrors).toEqual([]);
});

test("falls back to IndexedDB with presence none when OPFS and BroadcastChannel are absent", async ({ page }) => {
	const pageErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	// Simulate an engine without these APIs before any app code runs. This is
	// the real feature-detection path, not a query-parameter shortcut.
	await page.addInitScript(() => {
		try {
			Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: undefined });
		} catch {
			(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
		}
		try {
			Object.defineProperty(navigator.storage, "getDirectory", { configurable: true, value: undefined });
		} catch {
			// A non-configurable StorageManager keeps OPFS; the test will fail
			// loudly on the backend assertion rather than silently pass.
		}
	});

	await page.goto("/?distro=none&persist=0&mem=128");
	await waitForRunning(page);
	await openFolder(page);

	await expect(page.getByTestId("files-backend")).toHaveText("indexeddb");
	const status = await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!);
	expect(status.backend).toBe("indexeddb");
	expect(status.presence).toBe("none");
	expect(status.coordination).toBe("web-locks");
	// The badge title carries the honest fallback notice.
	await expect(page.getByTestId("files-backend")).toHaveAttribute("title", /OPFS unavailable/);

	const written = await page.evaluate(async () => {
		const folder = (window as TabWindow).__webmachine!.sharedFolder!;
		const result = await folder.write("fallback.txt", new TextEncoder().encode("no-opfs\n"));
		await folder.flush();
		return result;
	});
	expect(written.persisted).toBe(true);
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.workFs.readText("/fallback.txt"))).toBe(
		"no-opfs\n",
	);
	expect(pageErrors).toEqual([]);
});
