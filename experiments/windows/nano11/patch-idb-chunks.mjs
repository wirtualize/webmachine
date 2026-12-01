#!/usr/bin/env node
/**
 * Write 1 MiB chunks back into an IdbDisk.
 *
 * Companion to dump-idb-chunks.mjs. Used for disk surgery that does not need a
 * full re-apply, e.g. replacing an MBR with a GPT laid out over the same
 * partition offsets (gpt-chunks.py) so bcdboot writes GUID device entries.
 *
 * Usage:
 *   node experiments/windows/nano11/patch-idb-chunks.mjs \
 *     --name win11-25h2-hdb --port 4310 \
 *     --chunk 0=/tmp/opencode/gpt-chunk0.bin \
 *     --chunk 16383=/tmp/opencode/gpt-chunk16383.bin
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const flags = parseArgs(process.argv.slice(2));
const NAME = flags.name ?? "win11-25h2-hdb";
const CHUNK = 1024 * 1024;

function parseArgs(argv) {
	const out = { chunks: [] };
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--name": out.name = next(); break;
			case "--port": out.port = Number(next()); break;
			case "--profile": out.profile = next(); break;
			case "--chunk": out.chunks.push(next()); break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	if (!out.chunks.length) throw new Error("pass at least one --chunk INDEX=FILE");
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

const writes = flags.chunks.map((spec) => {
	const [index, file] = spec.split("=");
	const data = readFileSync(file);
	if (data.length !== CHUNK) throw new Error(`${file}: ${data.length} bytes, need ${CHUNK}`);
	return { index: Number(index), base64: data.toString("base64") };
});

const report = await page.evaluate(async ({ name, writes }) => {
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(`v64-disk:${name}`, 1);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	const results = [];
	for (const { index, base64 } of writes) {
		const binary = atob(base64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		await new Promise((resolve, reject) => {
			const tx = db.transaction("chunks", "readwrite");
			tx.objectStore("chunks").put({ index, data: bytes.buffer });
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
		const record = await new Promise((resolve, reject) => {
			const request = db.transaction("chunks", "readonly").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		const back = new Uint8Array(record.data);
		results.push({ index, bytes: back.length, matches: back.every((value, i) => value === bytes[i]) });
	}
	return results;
}, { name: NAME, writes });

console.log(JSON.stringify(report));
await context.close().catch(() => {});
try {
	process.kill(-child.pid, "SIGTERM");
} catch {
	child.kill("SIGTERM");
}
if (!report.every((entry) => entry.matches)) process.exit(1);
process.exit(0);
