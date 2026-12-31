import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

/**
 * OpfsDisk contract gate.
 *
 * OPFS is browser-only, and the fast primitive (`FileSystemSyncAccessHandle`)
 * is worker-only, so the adapter is exercised on a real origin: write a pattern
 * spanning two 16 MiB segments, read it back, flush, close, reopen a new
 * instance with the same name, and verify the bytes and lazy segment files.
 * This is the settling experiment from the disk-performance audit short of a
 * full Windows boot: byte-identical reads through the worker, no quota error.
 */

const REPO = process.cwd();
const DISK_NAME = "wm-opfs-test";

/** Import the source module through Vite's /@fs so the worker resolves too. */
async function importAdapter(page: Page): Promise<void> {
	await page.evaluate(async (modulePath) => {
		const mod = (await import(/* @vite-ignore */ modulePath)) as unknown as {
			OpfsDisk: new (sizeBytes: number, name: string) => unknown;
		};
		(window as unknown as { __opfs: typeof mod }).__opfs = mod;
	}, `/@fs${path.join(REPO, "packages/v64/src/opfs-disk.ts")}`);
}

test("OpfsDisk stores, flushes and reopens a sparse image byte-for-byte", async ({ page }) => {
	test.skip(
		!(await isChromium(page)),
		"OPFS createSyncAccessHandle in a worker is only checked in Chromium here",
	);
	await page.goto("/windows.html?disk=0&iso=none");
	await expect(page.locator("#win-state")).toBeVisible();
	await importAdapter(page);

	const result = await page.evaluate(async (name) => {
		const { OpfsDisk, deleteOpfsDisk } = (window as unknown as {
			__opfs: {
				OpfsDisk: new (sizeBytes: number, name: string) => {
					load(): Promise<void>;
					set(start: number, data: Uint8Array): Promise<void>;
					get(start: number, length: number): Promise<Uint8Array>;
					flush(cb?: (error?: unknown) => void): void;
					close(cb?: (error?: unknown) => void): void;
					mark(): number;
					generation(): number;
				};
				deleteOpfsDisk(name: string): Promise<void>;
			};
		}).__opfs;

		await deleteOpfsDisk(name).catch(() => undefined);
		const sizeMiB = 48; // three 16 MiB segments, so 20 MiB lands in segment 1
		const disk = new OpfsDisk(sizeMiB * 1024 * 1024, name);
		await disk.load();
		const initialGeneration = disk.generation();
		// A snapshot reference taken at generation 0: the first write after it
		// advances the generation once (not per set), before the segment bytes.
		disk.mark();

		const first = new Uint8Array(64 * 1024);
		for (let index = 0; index < first.length; index++) first[index] = (index * 31 + 7) & 0xff;
		const second = new Uint8Array(4096).fill(0xa5);
		await disk.set(0, first);
		await disk.set(20 * 1024 * 1024 + 1234, second);

		const readFirst = await disk.get(0, first.length);
		const readSecond = await disk.get(20 * 1024 * 1024 + 1234, second.length);
		const zeros = await disk.get(8 * 1024 * 1024, 4096); // untouched range
		const generation = disk.generation();

		await new Promise<void>((resolve, reject) => disk.flush((error) => (error ? reject(error) : resolve())));
		await new Promise<void>((resolve) => disk.close(() => resolve()));

		const reopened = new OpfsDisk(sizeMiB * 1024 * 1024, name);
		await reopened.load();
		const reopenedGeneration = reopened.generation();
		const afterReopen = await reopened.get(20 * 1024 * 1024 + 1234, second.length);
		await new Promise<void>((resolve) => reopened.close(() => resolve()));

		// Lazily created segment files: only the two touched segments exist.
		const root = await navigator.storage.getDirectory();
		const dir = await root.getDirectoryHandle(`v64-opfs:${name}`, { create: false });
		const segments: string[] = [];
		for await (const entry of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) {
			segments.push(entry[0]);
		}
		await deleteOpfsDisk(name).catch(() => undefined);

		const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);
		return {
			first: same(first, readFirst),
			second: same(second, readSecond),
			zeros: zeros.every((value) => value === 0),
			reopened: same(second, afterReopen),
			initialGeneration,
			generation,
			reopenedGeneration,
			segments: segments.sort(),
		};
	}, DISK_NAME);

	expect(result.first).toBe(true);
	expect(result.second).toBe(true);
	expect(result.zeros).toBe(true);
	expect(result.reopened).toBe(true);
	expect(result.initialGeneration).toBe(0);
	expect(result.generation).toBe(1);
	expect(result.reopenedGeneration).toBe(1);
	expect(result.segments).toEqual(["meta.json", "seg-000000.bin", "seg-000001.bin"]);
});

async function isChromium(page: Page): Promise<boolean> {
	return await page.evaluate(() => navigator.userAgent.includes("Chrome/"));
}

test("close() commits without an explicit flush", async ({ page }) => {
	test.skip(!(await isChromium(page)), "OPFS createSyncAccessHandle in a worker is only checked in Chromium here");
	await page.goto("/windows.html?disk=0&iso=none");
	await expect(page.locator("#win-state")).toBeVisible();
	await importAdapter(page);

	const result = await page.evaluate(async (name) => {
		const { OpfsDisk, deleteOpfsDisk } = (window as unknown as {
			__opfs: {
				OpfsDisk: new (sizeBytes: number, name: string) => {
					load(): Promise<void>;
					set(start: number, data: Uint8Array): Promise<void>;
					get(start: number, length: number): Promise<Uint8Array>;
					close(cb?: () => void): void;
				};
				deleteOpfsDisk(name: string): Promise<void>;
			};
		}).__opfs;

		await deleteOpfsDisk(name).catch(() => undefined);
		const disk = new OpfsDisk(16 * 1024 * 1024, name);
		await disk.load();
		const pattern = new Uint8Array(32 * 1024).map((_, index) => (index * 7 + 3) & 0xff);
		await disk.set(4096, pattern);
		// No flush(): close() must commit the dirty segments itself.
		await new Promise<void>((resolve) => disk.close(() => resolve()));

		const reopened = new OpfsDisk(16 * 1024 * 1024, name);
		await reopened.load();
		const after = await reopened.get(4096, pattern.length);
		await new Promise<void>((resolve) => reopened.close(() => resolve()));
		await deleteOpfsDisk(name).catch(() => undefined);
		return { same: after.length === pattern.length && after.every((value, index) => value === pattern[index]) };
	}, `${DISK_NAME}-close`);

	expect(result.same).toBe(true);
});

test("the read-ahead cache is invalidated by overlapping writes", async ({ page }) => {
	test.skip(!(await isChromium(page)), "OPFS createSyncAccessHandle in a worker is only checked in Chromium here");
	await page.goto("/windows.html?disk=0&iso=none");
	await expect(page.locator("#win-state")).toBeVisible();
	await importAdapter(page);

	const result = await page.evaluate(async (name) => {
		const { OpfsDisk, deleteOpfsDisk } = (window as unknown as {
			__opfs: {
				OpfsDisk: new (sizeBytes: number, name: string) => {
					load(): Promise<void>;
					set(start: number, data: Uint8Array): Promise<void>;
					get(start: number, length: number): Promise<Uint8Array>;
					close(cb?: () => void): void;
				};
				deleteOpfsDisk(name: string): Promise<void>;
			};
		}).__opfs;

		await deleteOpfsDisk(name).catch(() => undefined);
		const disk = new OpfsDisk(8 * 1024 * 1024, name);
		await disk.load();

		const base = new Uint8Array(8192).fill(0x11);
		await disk.set(0, base);
		const firstRead = await disk.get(0, base.length); // fills the 64 KiB block cache

		// Overwrite 1024 bytes in the middle: the cached block must be dropped.
		const patch = new Uint8Array(1024).fill(0x22);
		await disk.set(2048, patch);
		const secondRead = await disk.get(0, base.length);

		// A read that crosses a 64 KiB block boundary.
		const crossing = await disk.get(64 * 1024 - 100, 200);
		const tail = await disk.get(64 * 1024 - 100, 100);
		const head = await disk.get(64 * 1024, 100);

		await new Promise<void>((resolve) => disk.close(() => resolve()));
		await deleteOpfsDisk(name).catch(() => undefined);

		const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
		return {
			firstOk: eq(firstRead, base),
			patched: secondRead[2047] === 0x11 && secondRead[2048] === 0x22 && secondRead[3071] === 0x22 && secondRead[3072] === 0x11,
			crossingZero: crossing.every((v) => v === 0),
			tailZero: tail.every((v) => v === 0),
			headZero: head.every((v) => v === 0),
		};
	}, `${DISK_NAME}-cache`);

	expect(result.firstOk).toBe(true);
	expect(result.patched).toBe(true);
	expect(result.crossingZero).toBe(true);
	expect(result.tailZero).toBe(true);
	expect(result.headZero).toBe(true);
});
