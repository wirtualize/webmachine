import { expect, test, type Page } from "@playwright/test";

/**
 * Two tabs of one origin share the durable shared folder. This gate proves the
 * Web Locks serialisation, the reload-before-write rule and the BroadcastChannel
 * presence notice with two real pages in one browser context (one Chromium).
 */

const LOCK_NAME = "webmachine-shared-folder";

interface TabFolder {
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
	const coordination = await page.evaluate(() => (window as TabWindow).__webmachine!.sharedFolder!.coordination);
	expect(coordination).toBe("web-locks");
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
	expect(await page.evaluate(() => (window as TabWindow).__webmachine!.workFs.readText("/queued.txt"))).toBe(
		"queued\n",
	);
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
