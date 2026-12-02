#!/usr/bin/env node
/**
 * Copy a v64 IdbDisk into an OpfsDisk (one-time migration, ADR-0012).
 *
 * Reads the IndexedDB chunk store through IdbDisk and writes the non-zero
 * chunks into the OPFS segment files through OpfsDisk, in the page where both
 * adapters run: the worker-owned sync access handle is browser-only. Zero
 * chunks are skipped because OPFS segments are created lazily and missing
 * bytes read as zeroes.
 *
 * Usage:
 *   node experiments/windows/nano11/migrate-idb-to-opfs.mjs \
 *     --from win10-ltsc --to win10-ltsc-opfs --size 12289 --port 4310
 */

import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MODULE = `/@fs${path.join(ROOT, "packages/v64/src")}`;

const flags = parseArgs(process.argv.slice(2));
const FROM = flags.from ?? "win10-ltsc";
const TO = flags.to ?? `${FROM}-opfs`;
const SIZE_MIB = flags.size ?? 12289;
const PORT = flags.port ?? 4310;
const PROFILE = flags.profile ?? "/home/agent/.cache/wm-nano11/profile-nano11";
const CHUNK = 1024 * 1024;

function parseArgs(argv) {
	const out = {};
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--from": out.from = next(); break;
			case "--to": out.to = next(); break;
			case "--size": out.size = Number(next()); break;
			case "--port": out.port = Number(next()); break;
			case "--profile": out.profile = next(); break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	return out;
}

const child = spawn("pnpm", ["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(PORT), "--strictPort"], {
	stdio: ["ignore", "pipe", "pipe"],
	detached: true,
});
child.stdout.on("data", () => {});
child.stderr.on("data", () => {});
const base = `http://127.0.0.1:${PORT}`;
let up = false;
for (let attempt = 0; attempt < 90 && !up; attempt++) {
	await delay(500);
	up = await fetch(`${base}/windows.html`, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
}
if (!up) throw new Error(`dev server did not come up on ${base}`);

const { chromium } = await import("@playwright/test");
const context = await chromium.launchPersistentContext(PROFILE, {
	headless: true,
	viewport: { width: 800, height: 600 },
	args: ["--disable-dev-shm-usage", "--disable-gpu"],
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(`${base}/windows.html?disk=0&iso=none`, { waitUntil: "domcontentloaded" });

const started = Date.now();
const result = await page.evaluate(
	async ({ modulePath, from, to, sizeMiB, chunk }) => {
		const idb = await import(/* @vite-ignore */ `${modulePath}/idb-disk.ts`);
		const opfs = await import(/* @vite-ignore */ `${modulePath}/opfs-disk.ts`);

		const size = sizeMiB * chunk;
		await opfs.deleteOpfsDisk(to).catch(() => undefined);
		const source = new idb.IdbDisk(size, from);
		const target = new opfs.OpfsDisk(size, to);
		await source.load();
		await target.load();

		let copied = 0;
		let copiedBytes = 0;
		for (let index = 0; index < sizeMiB; index++) {
			const data = await source.get(index * chunk, chunk);
			let nonzero = false;
			for (let offset = 0; offset < data.length; offset++) {
				if (data[offset] !== 0) {
					nonzero = true;
					break;
				}
			}
			if (!nonzero) continue;
			await target.set(index * chunk, data);
			copied++;
			copiedBytes += data.length;
		}
		await new Promise((resolve, reject) => target.flush((error) => (error ? reject(error) : resolve())));
		await new Promise((resolve) => source.close(() => resolve()));
		await new Promise((resolve) => target.close(() => resolve()));
		return { copied, copiedBytes };
	},
	{ modulePath: MODULE, from: FROM, to: TO, sizeMiB: SIZE_MIB, chunk: CHUNK },
);

console.log(
	JSON.stringify({
		from: FROM,
		to: TO,
		sizeMiB: SIZE_MIB,
		chunks: result.copied,
		bytes: result.copiedBytes,
		seconds: Math.round((Date.now() - started) / 1000),
	}),
);

await context.close().catch(() => undefined);
try {
	process.kill(-child.pid, "SIGTERM");
} catch {
	child.kill("SIGTERM");
}
process.exit(0);
