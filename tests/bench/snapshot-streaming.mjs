#!/usr/bin/env node
/**
 * Peak memory and wall time of a durable suspend and resume, buffered versus
 * streamed, in Chromium with the real IndexedDB store.
 *
 *   node tests/bench/snapshot-streaming.mjs [--sizes 64,128,256,512]
 *        [--guests idle,dirty] [--paths image,buffered,streamed]
 *        [--url http://127.0.0.1:4173] [--out bench/results]
 *
 * Needs `pnpm build`. Without --url it starts the dev server itself.
 *
 * Paths:
 *   image           only `machine.snapshot({ stop: true })`: the copy of guest
 *                   memory Unkernel makes before any caller sees a snapshot,
 *                   the floor no SDK-side change can go below; and a restore
 *                   from that copy, still in memory and so not counted.
 *   buffered        the path before ADR-0015: snapshotCompressedBytes() ->
 *                   splitSnapshotChunks() -> IndexedDB, and get all chunks ->
 *                   joinSnapshotChunks() -> restoreBytes(). Chunks are copied
 *                   before put(), which the old demo did not do: it stored
 *                   views, so every record carried the whole container. This
 *                   variant is therefore kinder to the old path.
 *   buffered-views  the same with the views stored as the old demo did. Writes
 *                   chunks x container bytes, so keep it to small guests.
 *   streamed        SnapshotStore + snapshotToChunks() / restoreFromChunks().
 *
 * A save's floor is the save of the `image` row. A restore's floor is the
 * restore of the `image` row plus one image (about `rawBytes`). The kernel is
 * compiled and booted once before a restore so that no path is charged for it.
 *
 * Guests: `idle` is the booted base shell; `dirty` also holds a quarter of its
 * memory in random (incompressible) tmpfs data. Every restored guest must
 * reproduce the SHA-256 of that data, or the run fails.
 *
 * Memory is resident set size from /proc/<pid>/statm, sampled every few
 * milliseconds, for the renderers alone and for the whole browser (IndexedDB
 * writes pass through the browser process). A figure is the peak minus the
 * value right before the operation, after a forced GC. Limits: a peak shorter
 * than the sampling interval can be missed; RSS counts pages the allocator has
 * freed but not returned, and garbage not collected yet, so it is what the
 * operating system has to provide and not what is reachable; and it needs
 * Linux. The settled figure after a resume is different: V8's own count of the
 * page's heap and buffer backing stores after a GC (CDP Runtime.getHeapUsage),
 * which includes the guest's memory. performance.measureUserAgentSpecificMemory()
 * would be the standard way to get it, but Playwright's headless Chromium
 * refuses the call.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const list = (name, fallback, allowed) => {
	const values = option(name, fallback).split(",").filter(Boolean);
	for (const value of values) if (allowed && !allowed.includes(value)) throw new Error(`bad --${name} entry ${value}`);
	return values;
};
const sizes = list("sizes", "64,128,256,512").map(Number);
if (sizes.some((size) => !Number.isInteger(size) || size < 64)) throw new Error("--sizes must be integers of at least 64");
const guests = list("guests", "idle,dirty", ["idle", "dirty"]);
const paths = list("paths", "image,buffered,streamed", ["image", "buffered", "buffered-views", "streamed"]);
const url = option("url", "");
const port = 4175;
const baseURL = url || `http://127.0.0.1:${port}`;
if (process.platform !== "linux") throw new Error("this benchmark reads /proc and needs Linux");
if (!existsSync(join(root, "packages/core/dist/index.js"))) throw new Error("run `pnpm build` first");

const PAGE_SIZE = 4096;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes) => Number((bytes / 1e6).toFixed(1));

/* ---------- resident memory of one browser ---------- */

function processes(userDataDir) {
	const all = new Map();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const command = readFileSync(`/proc/${entry}/cmdline`, "utf8");
			const parent = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${entry}/status`, "utf8"))?.[1]);
			all.set(Number(entry), { command, parent });
		} catch {
			// The process ended while we looked.
		}
	}
	const own = new Set([...all].filter(([, { command }]) => command.includes(userDataDir)).map(([pid]) => pid));
	for (let grew = true; grew; ) {
		grew = false;
		for (const [pid, { parent }] of all) {
			if (own.has(parent) && !own.has(pid)) {
				own.add(pid);
				grew = true;
			}
		}
	}
	return [...own].map((pid) => ({ pid, renderer: all.get(pid).command.includes("--type=renderer") }));
}

function resident(pids) {
	const sum = { renderer: 0, browser: 0 };
	for (const { pid, renderer } of pids) {
		try {
			const bytes = Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * PAGE_SIZE;
			sum.browser += bytes;
			if (renderer) sum.renderer += bytes;
		} catch {
			// Ended.
		}
	}
	return sum;
}

/** Run `task` while sampling; returns its result and the growth over the start. */
async function sampled(userDataDir, task) {
	const pids = processes(userDataDir);
	if (!pids.some((entry) => entry.renderer)) throw new Error("no renderer process found");
	const before = resident(pids);
	const peak = { ...before };
	let samples = 0;
	let running = true;
	const loop = (async () => {
		while (running) {
			const now = resident(pids);
			peak.renderer = Math.max(peak.renderer, now.renderer);
			peak.browser = Math.max(peak.browser, now.browser);
			samples++;
			await sleep(3);
		}
	})();
	try {
		const result = await task();
		return {
			result,
			memory: {
				rendererPeakMB: mb(peak.renderer - before.renderer),
				browserPeakMB: mb(peak.browser - before.browser),
				samples,
			},
		};
	} finally {
		running = false;
		await loop;
	}
}

/* ---------- code that runs in the page ---------- */

async function installPage() {
	const sdk = await import("/@id/@wirtualize/webmachine");
	const { decodeSnapshot } = await import("/@id/unkernel");
	const { SnapshotStore } = await import("/src/snapshot-store.ts");
	const { WebMachine } = sdk;
	const sh = async (machine, script) => {
		const result = await machine.exec("sh", ["-c", script]);
		if (result.exitCode !== 0) throw new Error(`guest: ${script}: ${result.stderr}`);
		return result.stdout.trim();
	};
	const openDb = () =>
		new Promise((resolve, reject) => {
			const request = indexedDB.open("bench-buffered", 1);
			request.onupgradeneeded = () => request.result.createObjectStore("snapshots");
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	const put = (db, value, key) =>
		new Promise((resolve, reject) => {
			const tx = db.transaction("snapshots", "readwrite");
			tx.objectStore("snapshots").put(value, key);
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error);
		});

	const save = {
		async image(machine) {
			window.image = await machine.snapshot({ stop: true });
			return {};
		},
		async buffered(machine, copy = true) {
			const container = await machine.snapshotCompressedBytes({ stop: true });
			const { manifest, chunks } = await sdk.splitSnapshotChunks(container);
			const db = await openDb();
			for (const [index, chunk] of chunks.entries()) await put(db, copy ? chunk.slice() : chunk, `latest:chunk:${index}`);
			await put(db, manifest, "latest");
			db.close();
			return { rawBytes: manifest.rawBytes, containerBytes: manifest.containerBytes, chunks: manifest.chunks };
		},
		"buffered-views": (machine) => save.buffered(machine, false),
		async streamed(machine) {
			const store = await SnapshotStore.open();
			const { manifest } = await store.save(
				() => ({}),
				(sink) => machine.snapshotToChunks(sink, { stop: true }),
			);
			store.close();
			return { rawBytes: manifest.rawBytes, containerBytes: manifest.containerBytes, chunks: manifest.chunks };
		},
	};
	const restore = {
		// The image is already in the baseline: the growth is the guest itself
		// and what booting it takes.
		image: () => WebMachine.restore(window.image, { display: false }),
		async buffered() {
			const db = await openDb();
			const store = db.transaction("snapshots", "readonly").objectStore("snapshots");
			const get = (key) =>
				new Promise((resolve, reject) => {
					const request = store.get(key);
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
			const manifest = await get("latest");
			const again = db.transaction("snapshots", "readonly").objectStore("snapshots");
			const chunks = await Promise.all(
				Array.from(
					{ length: manifest.chunks },
					(_, index) =>
						new Promise((resolve, reject) => {
							const request = again.get(`latest:chunk:${index}`);
							request.onsuccess = () => resolve(request.result);
							request.onerror = () => reject(request.error);
						}),
				),
			);
			db.close();
			const container = await sdk.joinSnapshotChunks(manifest, chunks);
			// What restoreBytes() does. Before ADR-0015 the kernel's options kept
			// this snapshot alive for the machine's lifetime; holding it here
			// reproduces that, since the current SDK no longer does.
			const snapshot = decodeSnapshot(await sdk.decodeSnapshotBytes(container));
			window.pinned = snapshot;
			return WebMachine.restore(snapshot, { display: false });
		},
		"buffered-views": () => restore.buffered(),
		async streamed() {
			const store = await SnapshotStore.open();
			const record = await store.latest();
			const machine = await store.load(record, (read) => WebMachine.restoreFromChunks(record, read, { display: false }));
			store.close();
			return machine;
		},
	};

	window.bench = {
		async boot(memoryMiB, fillMiB) {
			window.machine = await WebMachine.boot({ memoryMiB, display: false });
			await sh(window.machine, "echo bench > /tmp/marker");
			if (fillMiB > 0) await sh(window.machine, `dd if=/dev/urandom of=/tmp/fill bs=1M count=${fillMiB} 2>/dev/null`);
			return sh(window.machine, "cat /tmp/marker /tmp/fill 2>/dev/null | sha256sum");
		},
		async save(path) {
			const { machine } = window;
			window.machine = undefined;
			const started = performance.now();
			const info = await save[path](machine);
			return { ms: performance.now() - started, ...info };
		},
		async restore(path) {
			const started = performance.now();
			window.machine = await restore[path]();
			return { ms: performance.now() - started };
		},
		/** Compile the kernel and warm the caches, so a restore is measured without them. */
		async warm() {
			await (await WebMachine.boot({ memoryMiB: 64, display: false })).stop();
		},
		check: () => sh(window.machine, "cat /tmp/marker /tmp/fill 2>/dev/null | sha256sum"),
		stop: () => window.machine.stop(),
	};
}

async function openPage(userDataDir) {
	const context = await chromium.launchPersistentContext(userDataDir, {
		headless: true,
		args: ["--js-flags=--expose-gc"],
	});
	const page = context.pages()[0] ?? (await context.newPage());
	// An empty cross-origin isolated page: no demo UI in the numbers.
	await page.route("**/bench-blank", (route) =>
		route.fulfill({
			contentType: "text/html",
			headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
			body: "<!doctype html><title>bench</title>",
		}),
	);
	await page.goto(`${baseURL}/bench-blank`);
	await page.evaluate(installPage);
	return { context, page, version: context.browser()?.version() };
}

/** Heap and backing stores the page still holds once garbage is gone. */
async function heldBytes(page) {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("HeapProfiler.collectGarbage");
	const usage = await cdp.send("Runtime.getHeapUsage");
	if (typeof usage.backingStorageSize !== "number") throw new Error("this Chromium does not report backing stores");
	return usage.usedSize + usage.backingStorageSize;
}

const settle = async (page) => {
	await page.evaluate(() => window.gc());
	await sleep(300);
};

async function scenario(memoryMiB, guest, path) {
	const userDataDir = mkdtempSync(join(tmpdir(), "wm-bench-"));
	const fillMiB = guest === "dirty" ? memoryMiB / 4 : 0;
	const row = { memoryMiB, guest, path, fillMiB };
	let session;
	try {
		session = await openPage(userDataDir);
		row.browserVersion = session.version;
		const expected = await session.page.evaluate(([mib, fill]) => window.bench.boot(mib, fill), [memoryMiB, fillMiB]);
		await settle(session.page);
		const saved = await sampled(userDataDir, () => session.page.evaluate((name) => window.bench.save(name), path));
		const { ms, ...sizes } = saved.result;
		row.save = { ms: Math.round(ms), ...saved.memory };
		Object.assign(row, sizes);
		if (path === "image") {
			await settle(session.page);
			const resumed = await sampled(userDataDir, () => session.page.evaluate(() => window.bench.restore("image")));
			row.restore = { ms: Math.round(resumed.result.ms), ...resumed.memory };
			return row;
		}
		row.storedBytes = await session.page.evaluate(async () => (await navigator.storage.estimate()).usage);
		await session.context.close();

		// A new browser: a resume after a restart, with nothing left over.
		session = await openPage(userDataDir);
		await session.page.evaluate(() => window.bench.warm());
		await settle(session.page);
		const restored = await sampled(userDataDir, () => session.page.evaluate((name) => window.bench.restore(name), path));
		row.restore = { ms: Math.round(restored.result.ms), ...restored.memory };
		const actual = await session.page.evaluate(() => window.bench.check());
		if (actual !== expected) throw new Error(`the restored guest's data changed: ${actual} instead of ${expected}`);
		row.guestDataVerified = true;
		row.restore.settledPageMB = mb(await heldBytes(session.page));
		await session.page.evaluate(() => window.bench.stop());
		return row;
	} finally {
		await session?.context.close().catch(() => undefined);
		rmSync(userDataDir, { recursive: true, force: true });
	}
}

function git(...command) {
	return execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
}

const server = url
	? undefined
	: spawn(
			"pnpm",
			["--filter", "@wirtualize/webmachine-web", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{ cwd: root, stdio: "ignore", detached: true },
		);
try {
	for (let attempt = 0; ; attempt++) {
		const up = await fetch(baseURL).then((response) => response.ok, () => false);
		if (up) break;
		if (attempt > 240) throw new Error(`no dev server at ${baseURL}`);
		await sleep(250);
	}
	const report = {
		benchmark: "snapshot-streaming",
		date: new Date().toISOString(),
		commit: git("rev-parse", "HEAD"),
		workingTreeClean: git("status", "--porcelain") === "",
		node: process.version,
		cpu: cpus()[0]?.model,
		threads: cpus().length,
		memoryBytes: totalmem(),
		loadAverageAtStart: loadavg(),
		memoryMetric: "peak RSS (/proc/<pid>/statm, sampled) minus RSS before the operation, MB = 1e6 bytes",
		rows: [],
	};
	for (const memoryMiB of sizes) {
		for (const guest of guests) {
			for (const path of paths) {
				const { browserVersion, ...row } = await scenario(memoryMiB, guest, path);
				report.browser ??= browserVersion;
				report.rows.push(row);
				const part = (name) =>
					row[name]
						? `${name} ${row[name].ms} ms, +${row[name].rendererPeakMB} MB renderer, +${row[name].browserPeakMB} MB browser`
						: "";
				console.log(
					`${memoryMiB} MiB ${guest} ${path}: ${[part("save"), part("restore")].filter(Boolean).join("; ")}` +
						`${row.restore?.settledPageMB ? `; settled ${row.restore.settledPageMB} MB` : ""}${row.containerBytes ? `; ${mb(row.rawBytes)} MB raw, ${mb(row.containerBytes)} MB container, ${mb(row.storedBytes)} MB stored` : ""}`,
				);
			}
		}
	}
	report.loadAverageAtEnd = loadavg();
	const out = join(root, option("out", "bench/results"), `${report.date.replace(/[:.]/g, "-")}-snapshot-streaming.json`);
	writeFileSync(out, `${JSON.stringify(report, null, "\t")}\n`);
	console.log(`wrote ${out}`);
} finally {
	if (server?.pid) {
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}
}
