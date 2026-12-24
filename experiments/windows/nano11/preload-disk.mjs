#!/usr/bin/env node
/**
 * Stream a host-built disk image into the lab origin's IdbDisk.
 *
 * DISM inside the emulated WinPE applies Windows at ~1%/several minutes, so a
 * full 25H2 apply would run for many hours. Instead the Windows filesystem is
 * applied on the host (wimlib on the ESD, ntfsresize, sfdisk MBR + 100 MiB
 * 0xEF ESP) and this driver copies the finished image into the exact
 * IndexedDB database IdbDisk uses ("v64-disk:<name>", store "chunks",
 * keyPath "index", 1 MiB chunks). Only non-zero chunks are stored, matching
 * IdbDisk's sparse contract. The machine must later be started from the SAME
 * origin (same --port) and profile, with --disk/--diskname matching, and no
 * --fresh.
 *
 * Usage (from the repo root, one Chromium at a time):
 *   node experiments/windows/nano11/preload-disk.mjs \
 *     --img /home/agent/.t3/tmp/disk.img --size 16384 \
 *     --name win11-25h2-hdb --port 4310 --out /tmp/opencode/win11-preload
 * Flags:
 *   --img PATH     host disk image (default $WM_NANO11_DISK_IMG)
 *   --name NAME    IdbDisk name (default win11-25h2-hdb)
 *   --size MiB     disk size; must equal the later run's --disk (default 16384)
 *   --at-chunk N   place the image at chunk N instead of 0 (1 MiB units), so a
 *                  bare filesystem image can be preloaded behind a separately
 *                  written MBR/GPT chunk 0 without a second full-size file
 *   --port PORT    dev server port; reuse it for the later machine runs
 *   --profile DIR  Chromium profile (default profile-nano11)
 *   --concurrency  parallel range fetches (default 8)
 *   --minutes N    give-up limit (default 90)
 *   --out DIR      evidence directory
 */

import { spawn } from "node:child_process";
import { mkdirSync, appendFileSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const flags = parseArgs(process.argv.slice(2));
const IMG = flags.img ?? process.env.WM_NANO11_DISK_IMG;
if (!IMG) throw new Error("pass --img PATH (or set WM_NANO11_DISK_IMG)");
const SIZE_MIB = flags.size ?? 16384;
const AT_CHUNK = flags.atChunk ?? 0;
const DISK_MIB = AT_CHUNK + SIZE_MIB;
const NAME = flags.name ?? "win11-25h2-hdb";
const URL_PATH = "/wm-disk.img";

const OUT = flags.out ?? "/tmp/opencode/win11-preload";
mkdirSync(OUT, { recursive: true });
const logLine = (line) => {
	appendFileSync(path.join(OUT, "log.txt"), `${new Date().toISOString()} ${line}\n`);
	console.log(line);
};

function parseArgs(argv) {
	const out = {};
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--img": out.img = next(); break;
			case "--name": out.name = next(); break;
			case "--size": out.size = Number(next()); break;
			case "--at-chunk": out.atChunk = Number(next()); break;
			case "--port": out.port = Number(next()); break;
			case "--profile": out.profile = next(); break;
			case "--concurrency": out.concurrency = Number(next()); break;
			case "--minutes": out.minutes = Number(next()); break;
			case "--out": out.out = next(); break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	return out;
}

const expectedBytes = statSync(IMG).size;
const expectedMib = expectedBytes / (1024 * 1024);
if (expectedMib !== SIZE_MIB) {
	throw new Error(`--size ${SIZE_MIB} MiB does not match ${IMG} (${expectedBytes} bytes = ${expectedMib} MiB)`);
}
logLine(`image: ${IMG} (${expectedBytes} bytes, ${SIZE_MIB} MiB)`);
logLine(`disk: ${DISK_MIB} MiB (${SIZE_MIB} image chunks at ${AT_CHUNK})`);

async function startServer(port) {
	if (!port) port = await freePort();
	const occupied = await fetch(`http://127.0.0.1:${port}/windows.html`, { method: "HEAD" })
		.then(() => true)
		.catch(() => false);
	if (occupied) throw new Error(`port ${port} is already serving a page; pass --port with a free port`);
	const child = spawn(
		process.platform === "win32" ? "pnpm.cmd" : "pnpm",
		["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(port), "--strictPort"],
		// detached puts pnpm and vite in one process group, so the cleanup
		// below also stops the Vite server pnpm spawned.
		{ env: { ...process.env, WM_NANO11_DISK_IMG: IMG }, stdio: ["ignore", "pipe", "pipe"], detached: true },
	);
	const stopServer = () => {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			child.kill("SIGTERM");
		}
	};
	child.stdout.on("data", (chunk) => logLine(`[vite] ${String(chunk).trimEnd()}`));
	child.stderr.on("data", (chunk) => logLine(`[vite:err] ${String(chunk).trimEnd()}`));
	const base = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 90; attempt++) {
		await delay(500);
		try {
			const response = await fetch(`${base}/windows.html`, { method: "HEAD" });
			if (response.ok) return { base, child, stopServer };
		} catch {
			// still starting
		}
	}
	stopServer();
	throw new Error(`the dev server did not come up on ${base}`);
}

const { chromium } = await import("playwright").catch(() => import("@playwright/test"));

async function freePort() {
	const { createServer } = await import("node:net");
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

const started = Date.now();
const server = await startServer(flags.port ?? 0);
const base = server.base;
logLine(`server: ${base}`);

const context = await chromium.launchPersistentContext(flags.profile ?? "/home/agent/.cache/wm-nano11/profile-nano11", {
	headless: true,
	viewport: { width: 1440, height: 1000 },
	args: ["--disable-dev-shm-usage", "--no-sandbox-arg-needed", "--disable-gpu"],
});
const page = context.pages()[0] ?? await context.newPage();
page.on("console", (message) => {
	const text = message.text();
	if (message.type() === "error" || text.includes("[preload]")) logLine(`[console] ${text}`);
});
page.on("pageerror", (error) => logLine(`[pageerror] ${error.message}`));

// The chunk data is ordinary IndexedDB content; the durableStorage grant keeps
// the multi-GiB database from being evicted while later runs boot from it.
const cdp = await context.newCDPSession(page);
try {
	await cdp.send("Browser.grantPermissions", { origin: base, permissions: ["durableStorage"] });
} catch (error) {
	logLine(`[storage] grant failed: ${error.message}`);
}

await page.goto(`${base}/windows.html?disk=0&iso=none`, { waitUntil: "domcontentloaded" });
logLine("page loaded; streaming chunks into IndexedDB");

await page.evaluate(
	async ({ name, url, chunks, concurrency, atChunk }) => {
		const CHUNK = 1024 * 1024;
		const state = (window.__preload = {
			state: "running",
			scanned: 0,
			stored: 0,
			storedBytes: 0,
			total: chunks,
			error: null,
		});
		const db = await new Promise((resolve, reject) => {
			const request = indexedDB.open(`v64-disk:${name}`, 1);
			request.onupgradeneeded = () => {
				const database = request.result;
				if (!database.objectStoreNames.contains("chunks")) {
					database.createObjectStore("chunks", { keyPath: "index" });
				}
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const put = (index, data) =>
			new Promise((resolve, reject) => {
				const tx = db.transaction("chunks", "readwrite");
				tx.objectStore("chunks").put({ index, data });
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error);
			});
		const remove = (index) =>
			new Promise((resolve, reject) => {
				const tx = db.transaction("chunks", "readwrite");
				tx.objectStore("chunks").delete(index);
				tx.oncomplete = () => resolve();
				tx.onerror = () => reject(tx.error);
			});
		let next = 0;
		const worker = async () => {
			for (;;) {
				const index = next++;
				if (index >= chunks) return;
				const response = await fetch(url, {
					headers: { Range: `bytes=${index * CHUNK}-${index * CHUNK + CHUNK - 1}` },
					cache: "no-store",
				});
				if (response.status !== 206 && !response.ok) {
					throw new Error(`range chunk ${index} -> HTTP ${response.status}`);
				}
				const data = await response.arrayBuffer();
				if (data.byteLength !== CHUNK) {
					throw new Error(`range chunk ${index} -> ${data.byteLength} bytes (want ${CHUNK})`);
				}
				const words = new Uint32Array(data);
				let nonzero = false;
				for (let k = 0; k < words.length; k++) {
					if (words[k] !== 0) {
						nonzero = true;
						break;
					}
				}
				if (nonzero) {
					await put(atChunk + index, data);
					state.stored++;
					state.storedBytes += CHUNK;
				} else {
					// Reloading over a used disk: a chunk that is zero in the image
					// must not keep what an earlier guest wrote there.
					await remove(atChunk + index);
				}
				state.scanned++;
				if (state.scanned % 512 === 0) console.log(`[preload] ${state.scanned}/${chunks} scanned, ${state.stored} stored`);
			}
		};
		try {
			await Promise.all(Array.from({ length: concurrency }, () => worker()));
			state.state = "done";
		} catch (error) {
			state.state = "error";
			state.error = String(error?.message ?? error);
		}
	},
	{ name: NAME, url: URL_PATH, chunks: SIZE_MIB, concurrency: flags.concurrency ?? 8, atChunk: AT_CHUNK },
);

const limitMs = (flags.minutes ?? 90) * 60_000;
let finalState = null;
while (Date.now() - started < limitMs) {
	await delay(3000);
	finalState = await page.evaluate(() => window.__preload).catch(() => null);
	if (!finalState) continue;
	logLine(
		`[+${Math.round((Date.now() - started) / 1000)}s] ${finalState.state} scanned=${finalState.scanned}/${finalState.total} stored=${finalState.stored} (${Math.round(finalState.storedBytes / 1048576)} MiB)${finalState.error ? ` error=${finalState.error}` : ""}`,
	);
	if (finalState.state !== "running") break;
}

const verify = await page.evaluate(async ({ name, atChunk }) => {
	const CHUNK = 1024 * 1024;
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(`v64-disk:${name}`, 1);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	const read = (index) =>
		new Promise((resolve, reject) => {
			const request = db.transaction("chunks", "readonly").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result ?? null);
			request.onerror = () => reject(request.error);
		});
	const count = await new Promise((resolve, reject) => {
		const request = db.transaction("chunks", "readonly").objectStore("chunks").count();
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	const mbr = await read(0);
	const fat = await read(1);
	const ntfs = await read(atChunk);
	const u8 = (record, offset, length) => {
		if (!record) return null;
		const view = new Uint8Array(record.data, offset, length);
		return String.fromCharCode(...view);
	};
	return {
		count,
		mbr: mbr ? { signature: u8(mbr, 510, 2), espType: new Uint8Array(mbr.data, 450, 1)[0], ntfsType: new Uint8Array(mbr.data, 466, 1)[0] } : null,
		fat: fat ? { oem: u8(fat, 3, 8), fsType: u8(fat, 82, 8) } : null,
		ntfs: ntfs ? { oem: u8(ntfs, 3, 8) } : null,
	};
}, { name: NAME, atChunk: AT_CHUNK });

logLine(`verify: ${JSON.stringify(verify)}`);
const ok =
	finalState?.state === "done" &&
	verify.count >= finalState.stored &&
	(AT_CHUNK > 0 || (verify.mbr?.signature === "\u0055\u00AA" && verify.mbr?.espType === 0xef && verify.mbr?.ntfsType === 0x07 && verify.fat?.fsType?.startsWith("FAT32"))) &&
	verify.ntfs?.oem?.startsWith("NTFS");

const summary = {
	schema: 1,
	kind: "nano11-preload-disk",
	startedAt: new Date(started).toISOString(),
	image: { path: IMG, bytes: expectedBytes, sizeMiB: SIZE_MIB },
	disk: { name: NAME, url: URL_PATH },
	origin: base,
	final: finalState,
	verify,
	verified: Boolean(ok),
};
writeFileSync(path.join(OUT, "result.json"), JSON.stringify(summary, null, 2) + "\n");
logLine(`preload ${ok ? "verified" : "FAILED verification"}; evidence in ${OUT}`);

await context.close().catch(() => undefined);
server.stopServer();
process.exit(ok ? 0 : 1);
