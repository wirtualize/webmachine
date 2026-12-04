#!/usr/bin/env node
/**
 * Export a range of 1 MiB chunks from an IdbDisk to a host file.
 *
 * The preloaded disk lives only in the browser profile's IndexedDB, so host
 * tools (pyfatfs, sha256sum, diff) cannot read it directly. This driver opens
 * the lab origin, reads the `v64-disk:<name>` chunk store and writes the
 * selected chunks in order, e.g. to reconstruct the 100 MiB ESP at chunk 1
 * and inspect a copied boot file byte for byte.
 *
 * Usage:
 *   node experiments/windows/nano11/dump-idb-chunks.mjs \
 *     --name win11-25h2-hdb --port 4310 --from 1 --to 100 --out /tmp/esp.img
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const flags = parseArgs(process.argv.slice(2));
const NAME = flags.name ?? "win11-25h2-hdb";
const FROM = flags.from ?? 0;
const TO = flags.to ?? 0;
const OUT = flags.out ?? "/tmp/opencode/idb-chunks.bin";
mkdirSync(path.dirname(OUT), { recursive: true });

function parseArgs(argv) {
	const out = {};
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--name": out.name = next(); break;
			case "--from": out.from = Number(next()); break;
			case "--to": out.to = Number(next()); break;
			case "--port": out.port = Number(next()); break;
			case "--profile": out.profile = next(); break;
			case "--out": out.out = next(); break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	return out;
}

const port = flags.port ?? 4310;
const child = spawn("pnpm", ["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(port), "--strictPort"], {
	stdio: ["ignore", "pipe", "pipe"],
	detached: true,
});
child.stdout.on("data", () => {});
child.stderr.on("data", () => {});
const base = `http://127.0.0.1:${port}`;
let up = false;
for (let attempt = 0; attempt < 90 && !up; attempt++) {
	await delay(500);
	up = await fetch(`${base}/windows.html`, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
}
if (!up) throw new Error(`dev server did not come up on ${base}`);

const { chromium } = await import("@playwright/test");
const context = await chromium.launchPersistentContext(flags.profile ?? "/home/agent/.cache/wm-nano11/profile-nano11", {
	headless: true,
	viewport: { width: 800, height: 600 },
	args: ["--disable-dev-shm-usage", "--disable-gpu"],
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(`${base}/windows.html?disk=0&iso=none`, { waitUntil: "domcontentloaded" });

const handle = await page.evaluateHandle(async (name) => {
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(`v64-disk:${name}`, 1);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	return async (index) => {
		const record = await new Promise((resolve, reject) => {
			const request = db.transaction("chunks", "readonly").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result ?? null);
			request.onerror = () => reject(request.error);
		});
		if (!record) return null;
		const bytes = new Uint8Array(record.data);
		let binary = "";
		const step = 32768;
		for (let offset = 0; offset < bytes.length; offset += step) {
			binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
		}
		return btoa(binary);
	};
}, NAME);

// Stream each chunk straight to disk. Buffering every chunk and concatenating
// needs ~2x the exported size (a 12 GiB disk peaked near 24 GiB and was
// OOM-killed at chunk 12 272/12 287), while this path stays at ~1 chunk.
const fd = openSync(OUT, "w");
try {
	for (let index = FROM; index <= TO; index++) {
		const encoded = await handle.evaluate((fn, i) => fn(i), index);
		const chunk = encoded ? Buffer.from(encoded, "base64") : Buffer.alloc(1024 * 1024);
		writeSync(fd, chunk);
		if ((index - FROM) % 16 === 0) console.error(`chunk ${index}/${TO}`);
	}
} finally {
	closeSync(fd);
}
console.error(`wrote ${OUT} (${(FROM)}..${TO} chunks)`);

await context.close().catch(() => {});
try {
	process.kill(-child.pid, "SIGTERM");
} catch {
	child.kill("SIGTERM");
}
process.exit(0);
