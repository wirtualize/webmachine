/**
 * Streamed, crash-safe suspend and resume (ADR-0015) through the demo page and
 * its real IndexedDB store. The base shell is enough: no staged assets needed.
 */
import { existsSync, readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const PAGE = "/?distro=none&persist=0&mem=64&chunkKiB=256";
/** Incompressible guest data, so a save takes long enough to be interrupted. */
const FILL = "dd if=/dev/urandom of=/tmp/fill bs=1M count=16 2>/dev/null; sha256sum /tmp/fill > /tmp/fill.sum";

interface StoreView {
	latest?: { sha256?: string; chunks?: number; chunkSlot?: string };
	/** Chunk keys per slot. */
	first: string[];
	second: string[];
}

async function running(page: Page): Promise<void> {
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
}

async function guest(page: Page, script: string): Promise<string> {
	const result = await page.evaluate((text) => window.__webmachine!.machine.exec("sh", ["-c", text]), script);
	expect(result.exitCode, result.stderr).toBe(0);
	return result.stdout.trim();
}

function readStore(page: Page): Promise<StoreView> {
	return page.evaluate(
		() =>
			new Promise<StoreView>((resolve, reject) => {
				const open = indexedDB.open("webmachine-snapshots", 1);
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const tx = open.result.transaction("snapshots", "readonly");
					const keys = tx.objectStore("snapshots").getAllKeys();
					const latest = tx.objectStore("snapshots").get("latest");
					tx.oncomplete = () => {
						open.result.close();
						const names = keys.result as string[];
						resolve({
							latest: latest.result as StoreView["latest"],
							first: names.filter((key) => key.startsWith("latest:chunk:")),
							second: names.filter((key) => key.startsWith("alternate:chunk:")),
						});
					};
				};
			}),
	);
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Click suspend and wait until the page reports the finished save. */
async function suspend(page: Page): Promise<NonNullable<Window["__wmSuspend"]>> {
	await page.evaluate(() => {
		window.__wmSuspend = undefined;
	});
	await button(page, "suspend").click();
	await page.waitForFunction(() => window.__wmSuspend !== undefined, undefined, { timeout: 120_000 });
	await expect(page.getByTestId("machine-state")).toContainText("suspended");
	return (await page.evaluate(() => window.__wmSuspend))!;
}

async function resumeSaved(page: Page): Promise<void> {
	await button(page, "resume saved").click();
	await expect(button(page, "resume saved")).toBeHidden({ timeout: 60_000 });
	await running(page);
}

test("a file and a running process survive a streamed suspend, reload and resume", async ({ page }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, `echo streamed > /tmp/marker; ${FILL}`);
	// Process state: a loop whose counter lives only in the shell's memory.
	await guest(
		page,
		"(i=0; while :; do i=$((i+1)); echo $i > /tmp/count.new; mv /tmp/count.new /tmp/count; sleep 0.05; done) >/dev/null 2>&1 & echo $! > /tmp/pid; sleep 0.3",
	);
	// The page reports progress while the guest is held.
	await page.evaluate(() => {
		const seen: string[] = [];
		(window as unknown as { seen: string[] }).seen = seen;
		new MutationObserver(() => seen.push(document.querySelector("#boot-strip")?.textContent ?? "")).observe(document.body, {
			subtree: true,
			childList: true,
			characterData: true,
		});
	});
	const saved = await suspend(page);
	expect(saved.chunked).toBe(true);
	expect(saved.chunks ?? 0).toBeGreaterThan(60);
	const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
	expect(seen.some((text) => /saving snapshot/.test(text) && /[1-9]\d?%/.test(text))).toBe(true);

	const store = await readStore(page);
	expect(store.latest?.sha256).toBe(saved.sha256);
	expect(store.first).toHaveLength(saved.chunks!);
	expect(store.second).toHaveLength(0);

	await page.reload();
	await running(page);
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("streamed");
	expect(await guest(page, "sha256sum -c /tmp/fill.sum")).toContain("OK");
	const before = Number(await guest(page, "kill -0 $(cat /tmp/pid) && cat /tmp/count"));
	expect(before).toBeGreaterThan(0);
	await guest(page, "sleep 0.4");
	expect(Number(await guest(page, "cat /tmp/count"))).toBeGreaterThan(before);
	const load = await page.evaluate(() => window.__wmSnapshotLoad);
	expect(load?.chunks).toBe(saved.chunks);
	// Read in bounded runs, not all at once.
	expect(load?.transactions ?? 0).toBeGreaterThan(1);
	expect(load?.transactions ?? 0).toBeLessThan(saved.chunks!);
});

test("a tab closed in the middle of a suspend keeps the previous snapshot", async ({ page, context }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo first > /tmp/marker");
	const first = await suspend(page);
	// Resuming in session keeps the stored snapshot: it has no disk to outdate it.
	await button(page, "resume").click();
	await running(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("first");
	await guest(page, `echo second > /tmp/marker; ${FILL}`);

	await button(page, "suspend").click();
	let midway: StoreView | undefined;
	await expect
		.poll(
			async () => {
				midway = await readStore(page);
				return midway.second.length;
			},
			{ timeout: 60_000, intervals: [20] },
		)
		.toBeGreaterThan(1);
	await page.close();
	// Really interrupted: chunks were written, nothing was published.
	expect(midway?.latest?.sha256).toBe(first.sha256);
	expect(midway?.first).toHaveLength(first.chunks!);

	const next = await context.newPage();
	await next.goto(PAGE);
	await running(next);
	const swept = await readStore(next);
	expect(swept.latest?.sha256).toBe(first.sha256);
	expect(swept.first).toHaveLength(first.chunks!);
	expect(swept.second).toHaveLength(0);
	await resumeSaved(next);
	expect(await guest(next, "cat /tmp/marker")).toBe("first");
});

test("consecutive suspends alternate slots and another tab does not disturb a save", async ({ page, context }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo first > /tmp/marker");
	await suspend(page);
	await button(page, "resume").click();
	await running(page);
	await guest(page, `echo second > /tmp/marker; ${FILL}`);
	await page.evaluate(() => {
		window.__wmSuspend = undefined;
	});
	await button(page, "suspend").click();
	await expect.poll(async () => (await readStore(page)).second.length, { timeout: 60_000, intervals: [20] }).toBeGreaterThan(0);
	// Opening the page removes orphans, but these chunks belong to a live save.
	const other = await context.newPage();
	await other.goto(PAGE);
	await page.waitForFunction(() => window.__wmSuspend !== undefined, undefined, { timeout: 120_000 });
	const saved = (await page.evaluate(() => window.__wmSuspend))!;
	expect(saved.chunked).toBe(true);
	const store = await readStore(page);
	expect(store.latest?.sha256).toBe(saved.sha256);
	expect(store.first).toHaveLength(0);
	expect(store.second).toHaveLength(saved.chunks!);
	await other.close();

	await page.reload();
	await running(page);
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker; sha256sum -c /tmp/fill.sum")).toMatch(/^second\n.*OK$/);
	const empty = await readStore(page);
	expect([empty.latest, ...empty.first, ...empty.second]).toEqual([undefined]);
});

test("a suspended tab keeps the snapshot it needs when another tab suspends", async ({ page, context }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo first tab > /tmp/marker");
	const first = await suspend(page);
	expect(first.chunked).toBe(true);

	const other = await context.newPage();
	await other.goto(PAGE);
	await running(other);
	await guest(other, "echo second tab > /tmp/marker");
	// The store has room for one published snapshot and the first tab has
	// nothing else to resume from, so the second keeps its own in memory.
	expect((await suspend(other)).chunked).toBe(false);
	expect((await readStore(page)).latest?.sha256).toBe(first.sha256);
	await button(page, "resume").click();
	await running(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("first tab");
	await button(other, "resume").click();
	await running(other);
	expect(await guest(other, "cat /tmp/marker")).toBe("second tab");
	// Once the first tab runs again, the second can store its machine.
	expect((await suspend(other)).chunked).toBe(true);
});

test("corrupt, swapped, truncated and missing chunks are refused by index and start nothing", async ({ page }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo intact > /tmp/marker");
	const saved = await suspend(page);
	expect(saved.chunks ?? 0).toBeGreaterThan(4);

	const damage = (kind: string) =>
		page.evaluate(async (what) => {
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				const open = indexedDB.open("webmachine-snapshots", 1);
				open.onsuccess = () => resolve(open.result);
				open.onerror = () => reject(open.error);
			});
			const within = <T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => T) =>
				new Promise<T>((resolve, reject) => {
					const tx = database.transaction("snapshots", mode);
					const result = body(tx.objectStore("snapshots"));
					tx.oncomplete = () => resolve(result);
					tx.onabort = () => reject(tx.error);
				});
			const keep = window as unknown as { intact?: [Uint8Array, Uint8Array] };
			if (!keep.intact) {
				const requests = await within("readonly", (store) => [store.get("latest:chunk:1"), store.get("latest:chunk:2")] as const);
				keep.intact = [requests[0].result as Uint8Array, requests[1].result as Uint8Array];
			}
			const [a, b] = keep.intact;
			const flipped = b.slice();
			flipped[1000]! ^= 1;
			const [first, second] = {
				corrupt: [a, flipped],
				swapped: [b, a],
				truncated: [a, b.slice(0, -1)],
				missing: [a, undefined],
				repair: [a, b],
			}[what] as [Uint8Array, Uint8Array | undefined];
			await within("readwrite", (store) => {
				store.put(first, "latest:chunk:1");
				if (second) store.put(second, "latest:chunk:2");
				else store.delete("latest:chunk:2");
			});
			database.close();
		}, kind);

	for (const [kind, message] of [
		["corrupt", /chunk 2 failed its SHA-256/],
		["swapped", /chunk 1 failed its SHA-256/],
		["truncated", /chunk 2 is \d+ bytes but/],
		["missing", /chunk 2 is missing/],
	] as const) {
		await damage(kind);
		await button(page, "resume saved").click();
		await expect(page.locator("#toast"), kind).toContainText(message, { timeout: 30_000 });
		await expect(button(page, "resume saved")).toBeEnabled();
		await expect(page.getByTestId("machine-state")).not.toHaveAttribute("data-state", "running");
	}
	// The refusals changed nothing: with the chunks put right it still resumes.
	await damage("repair");
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("intact");
});

test("a store that fails midway loses neither the machine nor the previous snapshot", async ({ page }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo first > /tmp/marker");
	const first = await suspend(page);
	await button(page, "resume").click();
	await running(page);
	await guest(page, "echo second > /tmp/marker");
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		let left = 3;
		IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
			if (this.name === "snapshots" && left-- === 0) throw new DOMException("no space (test)", "QuotaExceededError");
			return put.apply(this, args);
		};
	});
	const memory = await suspend(page);
	expect(memory.chunked).toBe(false);
	await expect(page.locator("#toast")).toContainText("in memory only");
	const store = await readStore(page);
	expect(store.latest?.sha256).toBe(first.sha256);
	expect(store.first).toHaveLength(first.chunks!);
	expect(store.second).toHaveLength(0);

	await button(page, "resume").click();
	await running(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("second");
	await page.reload();
	await running(page);
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("first");
});

test("resumes chunks an older build stored as views of the whole container", async ({ page }) => {
	await page.goto(PAGE);
	await running(page);
	await guest(page, "echo older > /tmp/marker");
	const stored = await page.evaluate(async () => {
		const machine = window.__webmachine!.machine;
		const container = await machine.snapshotCompressedBytes({ stop: true });
		// The previous build's writer, down to the views and the bare keys.
		const hex = async (bytes: Uint8Array) =>
			[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
		const chunkBytes = 512 * 1024;
		const chunks: Uint8Array[] = [];
		for (let at = 0; at < container.byteLength; at += chunkBytes) chunks.push(container.subarray(at, at + chunkBytes));
		const record = {
			createdAt: new Date().toISOString(),
			memoryMiB: 64,
			persistence: false,
			format: "wmsnap-chunks/1",
			containerBytes: container.byteLength,
			chunkBytes,
			chunks: chunks.length,
			sha256: await hex(container),
			chunkSha256: await Promise.all(chunks.map(hex)),
			rawBytes: new DataView(container.buffer, container.byteOffset).getUint32(10, true),
		};
		return new Promise<{ chunks: number; recordBytes: number; containerBytes: number }>((resolve, reject) => {
			const open = indexedDB.open("webmachine-snapshots", 1);
			open.onerror = () => reject(open.error);
			open.onsuccess = () => {
				const tx = open.result.transaction("snapshots", "readwrite");
				const store = tx.objectStore("snapshots");
				for (const [index, chunk] of chunks.entries()) store.put(chunk, `latest:chunk:${index}`);
				store.put(record, "latest");
				const back = store.get("latest:chunk:1");
				tx.oncomplete = () => {
					open.result.close();
					const recordBytes = (back.result as Uint8Array).buffer.byteLength;
					resolve({ chunks: chunks.length, recordBytes, containerBytes: container.byteLength });
				};
				tx.onabort = () => reject(tx.error);
			};
		});
	});
	expect(stored.chunks).toBeGreaterThan(3);
	// Why the new store never puts a view: each record holds the whole container.
	expect(stored.recordBytes).toBe(stored.containerBytes);

	await page.reload();
	await running(page);
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker")).toBe("older");
});

test("a persistent disk written after a streamed snapshot is still refused", async ({ page }) => {
	await page.goto("/?distro=none&persist=0&mem=64");
	await running(page);
	const result = await page.evaluate(async () => {
		type Chunks = { write(index: number, bytes: Uint8Array): void; commit(manifest: unknown): void };
		interface Streaming {
			dataDisk?: { gen: number };
			exec(file: string, args: string[]): Promise<{ stdout: string; exitCode: number | null }>;
			snapshotToChunks(sink: Chunks, options: { stop: boolean }): Promise<unknown>;
			exited: Promise<unknown>;
			stop(): Promise<unknown>;
			closeDataDisk(): Promise<void>;
		}
		const api = window.__webmachine!.WebMachine as unknown as {
			boot(spec: object): Promise<Streaming>;
			restoreFromChunks(manifest: unknown, read: (index: number) => Uint8Array | undefined, spec: object): Promise<Streaming>;
		};
		await window.__webmachine!.machine.stop();
		const spec = { memoryMiB: 64, display: false, persistence: true };
		const machine = await api.boot(spec);
		await machine.exec("sh", ["-c", "echo kept > /tmp/marker; echo disk > /data/marker; sync"]);
		const disk = machine.dataDisk!;
		const chunks: Uint8Array[] = [];
		const manifest = await machine.snapshotToChunks(
			{ write: (_, bytes) => void chunks.push(bytes.slice()), commit: () => undefined },
			{ stop: true },
		);
		await machine.exited;
		const read = (index: number) => chunks[index];
		const restored = await api.restoreFromChunks(manifest, read, { display: false, persistence: true, dataDisk: disk });
		const files = (await restored.exec("sh", ["-c", "cat /tmp/marker /data/marker"])).stdout;
		await restored.exec("sh", ["-c", "echo changed > /data/marker; sync"]);
		await restored.stop();
		await restored.closeDataDisk();
		const refused = await api.restoreFromChunks(manifest, read, { display: false, persistence: true }).then(
			() => "resumed",
			(error: Error) => error.message,
		);
		return { files, refused };
	});
	expect(result.files).toBe("kept\ndisk\n");
	expect(result.refused).toMatch(/written after the snapshot/);
});


test("suspends, reloads and resumes a worker-mode machine with its persistent disk", async ({ page }) => {
	test.setTimeout(240_000);
	await page.goto("/?distro=none&persist=1&mem=64&worker=1&chunkKiB=256");
	await running(page);
	expect(await page.evaluate(() => window.__webmachine!.machine.persistence)).toMatchObject({
		enabled: true,
		snapshot: true,
	});
	await guest(page, "echo worker-stream > /tmp/marker; echo worker-disk > /data/marker; sync");
	const saved = await suspend(page);
	expect(saved.persistence).toBe(true);
	expect(saved.chunked).toBe(true);

	await button(page, "resume").click();
	await running(page);
	expect(await guest(page, "cat /tmp/marker /data/marker")).toBe("worker-stream\nworker-disk");
	// A persistent-disk snapshot cannot survive an in-session resume: the
	// running guest may write to the disk and advance its generation, so the
	// demo drops the stored snapshot explicitly. Suspend again for the reload.
	const cleared = await readStore(page);
	expect(cleared.latest).toBeUndefined();
	expect([...cleared.first, ...cleared.second]).toEqual([]);

	const second = await suspend(page);
	expect(second.persistence).toBe(true);
	expect(second.chunked).toBe(true);
	expect(second.sha256).not.toBe(saved.sha256);
	await page.reload();
	await expect(button(page, "resume saved")).toBeVisible({ timeout: 60_000 });
	await resumeSaved(page);
	expect(await guest(page, "cat /tmp/marker /data/marker")).toBe("worker-stream\nworker-disk");
});

test("streams a custom-kernel machine with its persistent disk out and back", async ({ page }) => {
	test.setTimeout(180_000);
	const wasm = readFileSync("node_modules/unkernel/dist/unkernel.wasm");
	await page.route("**/kernels/custom-stream.wasm", (route) =>
		route.fulfill({ status: 200, contentType: "application/wasm", body: wasm }),
	);
	await page.goto("/?distro=none&persist=0&mem=64");
	await running(page);
	const result = await page.evaluate(async () => {
		type Chunks = { write(index: number, bytes: Uint8Array): void; commit(manifest: unknown): void };
		interface Machine {
			persistence: { enabled: boolean; snapshot?: boolean; notice?: string };
			dataDisk?: { gen: number; identity?: string };
			exec(file: string, args: string[]): Promise<{ stdout: string; exitCode: number | null }>;
			snapshotToChunks(sink: Chunks, options: { stop: boolean }): Promise<unknown>;
			exited: Promise<unknown>;
			stop(): Promise<unknown>;
			closeDataDisk(): Promise<void>;
		}
		const api = window.__webmachine!.WebMachine as unknown as {
			boot(spec: object): Promise<Machine>;
			restoreFromChunks(
				manifest: unknown,
				read: (index: number) => Uint8Array | undefined,
				spec: object,
			): Promise<Machine>;
		};
		await window.__webmachine!.machine.stop();
		const spec = {
			memoryMiB: 64,
			display: false,
			persistence: true,
			kernelUrl: "/kernels/custom-stream.wasm",
		};
		const machine = await api.boot(spec);
		const persistence = { ...machine.persistence };
		const hasDisk = Boolean(machine.dataDisk);
		await machine.exec("sh", ["-c", "echo custom-kept > /tmp/marker; echo custom-disk > /data/marker; sync"]);
		const chunks: Uint8Array[] = [];
		const manifest = await machine.snapshotToChunks(
			{ write: (_, bytes) => void chunks.push(bytes.slice()), commit: () => undefined },
			{ stop: true },
		);
		await machine.exited;
		await machine.closeDataDisk();
		const read = (index: number) => chunks[index];
		const restored = await api.restoreFromChunks(manifest, read, {
			display: false,
			persistence: true,
			kernelUrl: spec.kernelUrl,
		});
		const files = (await restored.exec("sh", ["-c", "cat /tmp/marker /data/marker"])).stdout;
		await restored.exec("sh", ["-c", "echo changed > /data/marker; sync"]);
		await restored.stop();
		await restored.closeDataDisk();
		const refused = await api
			.restoreFromChunks(manifest, read, {
				display: false,
				persistence: true,
				kernelUrl: spec.kernelUrl,
			})
			.then(
				() => "resumed",
				(error: Error) => error.message,
			);
		return { persistence, hasDisk, files, refused };
	});
	expect(result.persistence).toMatchObject({ enabled: true, snapshot: true });
	expect(result.hasDisk).toBe(true);
	expect(result.files).toBe("custom-kept\ncustom-disk\n");
	expect(result.refused).toMatch(/written after the snapshot/);
});

const smpKernel = "apps/web/public/kernels/unkernel-smp.wasm";

test("streams a two-CPU SMP machine with its persistent disk out and back", async ({ page }) => {
	test.skip(!existsSync(smpKernel), "SMP kernel absent; run `pnpm setup:smp`");
	test.setTimeout(240_000);
	await page.goto("/?distro=none&persist=0&mem=64");
	await running(page);
	const result = await page.evaluate(async () => {
		type Chunks = { write(index: number, bytes: Uint8Array): void; commit(manifest: unknown): void };
		interface Machine {
			persistence: { enabled: boolean; snapshot?: boolean; notice?: string };
			exec(file: string, args: string[]): Promise<{ stdout: string; exitCode: number | null }>;
			snapshotToChunks(sink: Chunks, options: { stop: boolean }): Promise<unknown>;
			exited: Promise<unknown>;
			stats(): { cpus: number } | undefined;
		}
		const api = window.__webmachine!.WebMachine as unknown as {
			boot(spec: object): Promise<Machine>;
			restoreFromChunks(
				manifest: unknown,
				read: (index: number) => Uint8Array | undefined,
				spec: object,
			): Promise<Machine>;
		};
		await window.__webmachine!.machine.stop();
		const spec = {
			memoryMiB: 64,
			display: false,
			worker: true,
			cpus: 2,
			persistence: true,
			kernelUrl: "/kernels/unkernel-smp.wasm",
		};
		const machine = await api.boot(spec);
		const persistence = { ...machine.persistence };
		await machine.exec("sh", ["-c", "echo smp-kept > /tmp/marker; echo smp-disk > /data/marker; sync"]);
		const chunks: Uint8Array[] = [];
		const manifest = await machine.snapshotToChunks(
			{ write: (_, bytes) => void chunks.push(bytes.slice()), commit: () => undefined },
			{ stop: true },
		);
		await machine.exited;
		const restored = await api.restoreFromChunks(manifest, (index) => chunks[index], {
			display: false,
			worker: true,
			cpus: 2,
			persistence: true,
			kernelUrl: spec.kernelUrl,
		});
		const files = (await restored.exec("sh", ["-c", "cat /tmp/marker /data/marker"])).stdout;
		const cpus = restored.stats()?.cpus ?? 0;
		return { persistence, files, cpus };
	});
	expect(result.persistence).toMatchObject({ enabled: true, snapshot: true });
	expect(result.files).toBe("smp-kept\nsmp-disk\n");
	expect(result.cpus).toBe(2);
});
