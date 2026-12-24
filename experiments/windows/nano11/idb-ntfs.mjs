#!/usr/bin/env node
/**
 * Read files out of the NTFS volume inside an IdbDisk without exporting it.
 *
 *   node experiments/windows/nano11/idb-ntfs.mjs --name win25-v2 --out DIR \
 *     [--find REGEX]... [--get /Windows/Panther/setupact.log]... [--max MiB]
 *     [--patch /path@OFFSET=OLDHEX:NEWHEX]...
 *
 * --find prints "size  mtime  path" for matching paths; --get copies files into
 * DIR (path separators become "__"). The volume must start at 1 MiB (LBA 2048),
 * as on every BIOS disk in this lab. The MFT is parsed in the page, so only the
 * requested file contents leave the browser. The guest must be off.
 * --patch overwrites bytes inside an existing file, and only when the old bytes
 * match; it never changes a file's size or the NTFS metadata.
 * Not supported: LZNT1/WOF-compressed and encrypted data (reported, not guessed).
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const flags = { find: [], get: [], patch: [], port: 4310, max: 512 };
for (let i = 2; i < process.argv.length; i += 2) {
	const key = process.argv[i].slice(2), value = process.argv[i + 1];
	if (key === "find" || key === "get" || key === "patch") flags[key].push(value);
	else flags[key] = key === "port" || key === "max" ? Number(value) : value;
}
if (!flags.name) throw new Error("--name is required");

const vite = spawn("pnpm", ["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(flags.port), "--strictPort"], { stdio: "ignore", detached: true });
const base = `http://127.0.0.1:${flags.port}`;
for (let n = 0, up = false; !up; n++) {
	if (n > 90 || vite.exitCode !== null) throw new Error(`dev server did not come up on ${base}`);
	await delay(300);
	up = await fetch(`${base}/windows.html`, { method: "HEAD" }).then((r) => r.ok).catch(() => false);
}
const { chromium } = await import("@playwright/test");
const context = await chromium.launchPersistentContext(flags.profile ?? "/home/agent/.cache/wm-nano11/profile-nano11", {
	headless: true, args: ["--disable-dev-shm-usage", "--disable-gpu"],
});
try {
	const page = context.pages()[0] ?? (await context.newPage());
	await page.goto(`${base}/windows.html?disk=0&iso=none`, { waitUntil: "domcontentloaded" });
	const count = await page.evaluate(openVolume, flags.name);
	console.error(`${count} MFT records`);
	for (const pattern of flags.find) {
		for (const row of await page.evaluate((p) => window.__ntfs.find(p), pattern)) console.log(`${String(row.size).padStart(12)}  ${row.mtime}  ${row.path}`);
	}
	for (const spec of flags.patch) {
		const [, file, offset, before, after] = /^(.*)@(\w+)=([0-9a-f]+):([0-9a-f]+)$/i.exec(spec) ?? [];
		if (!file || before.length !== after.length) throw new Error(`bad --patch ${spec}`);
		console.log(`patch ${file}@${offset}: ${await page.evaluate((a) => window.__ntfs.patch(...a), [file, Number(offset), before, after])}`);
	}
	for (const file of flags.get) {
		const meta = await page.evaluate((p) => window.__ntfs.open(p), file);
		if (meta.error) { console.log(`${file}: ${meta.error}`); continue; }
		if (meta.size > flags.max * 1048576) { console.log(`${file}: ${meta.size} bytes is over --max`); continue; }
		const parts = [];
		for (let at = 0; at < meta.size; at += 4194304) {
			parts.push(Buffer.from(await page.evaluate(([p, a]) => window.__ntfs.read(p, a, 4194304), [file, at]), "base64"));
		}
		mkdirSync(flags.out, { recursive: true });
		const target = path.join(flags.out, file.replace(/^\//, "").replaceAll("/", "__"));
		writeFileSync(target, Buffer.concat(parts));
		console.log(`${file}: ${meta.size} bytes -> ${target}`);
	}
} finally {
	await context.close().catch(() => undefined);
	try { process.kill(-vite.pid, "SIGTERM"); } catch { vite.kill("SIGTERM"); }
}
process.exit(0);

/** Runs in the page: parse the MFT and leave a reader in window.__ntfs. */
async function openVolume(name) {
	const db = await new Promise((resolve, reject) => {
		const request = indexedDB.open(`v64-disk:${name}`);
		request.onupgradeneeded = () => { request.transaction.abort(); };
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(new Error(`no IdbDisk ${name} in this origin`));
	});
	const MIB = 1048576, cache = new Map();
	const chunk = async (index) => {
		if (cache.has(index)) return cache.get(index);
		const record = await new Promise((resolve, reject) => {
			const request = db.transaction("chunks").objectStore("chunks").get(index);
			request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
		});
		const bytes = record ? new Uint8Array(record.data) : new Uint8Array(MIB);
		cache.set(index, bytes);
		if (cache.size > 64) cache.delete(cache.keys().next().value);
		return bytes;
	};
	const disk = async (offset, length) => {
		const out = new Uint8Array(length);
		for (let done = 0; done < length;) {
			const at = offset + done, room = Math.min(length - done, MIB - (at % MIB));
			out.set((await chunk(Math.floor(at / MIB))).subarray(at % MIB, (at % MIB) + room), done);
			done += room;
		}
		return out;
	};
	const boot = new DataView((await disk(MIB, 512)).buffer);
	const sector = boot.getUint16(11, true), cluster = sector * boot.getUint8(13);
	const perRecord = boot.getInt8(64), size = perRecord > 0 ? perRecord * cluster : 1 << -perRecord;
	const mftAt = MIB + Number(boot.getBigUint64(48, true)) * cluster;

	const fix = (bytes) => {
		const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (v.getUint32(0, true) !== 0x454c4946) return null;
		const usa = v.getUint16(4, true), n = v.getUint16(6, true);
		for (let i = 1; i < n; i++) v.setUint16(i * 512 - 2, v.getUint16(usa + i * 2, true), true);
		return v;
	};
	const attributes = function* (v) {
		for (let at = v.getUint16(20, true); at + 8 < v.byteLength;) {
			const type = v.getUint32(at, true), length = v.getUint32(at + 4, true);
			if (type === 0xffffffff || !length) return;
			const nameLength = v.getUint8(at + 9);
			let label = "";
			for (let i = 0; i < nameLength; i++) label += String.fromCharCode(v.getUint16(at + v.getUint16(at + 10, true) + i * 2, true));
			yield { at, type, length, name: label, resident: !v.getUint8(at + 8), flags: v.getUint16(at + 12, true) };
			at += length;
		}
	};
	const runs = (v, a) => {
		const list = [];
		let lcn = 0, at = a.at + v.getUint16(a.at + 32, true);
		for (let head; (head = v.getUint8(at)) !== 0;) {
			const ln = head & 15, on = head >> 4;
			let count = 0, delta = 0;
			for (let i = ln - 1; i >= 0; i--) count = count * 256 + v.getUint8(at + 1 + i);
			for (let i = on - 1; i >= 0; i--) delta = delta * 256 + (i === on - 1 ? v.getInt8(at + 1 + ln + i) : v.getUint8(at + 1 + ln + i));
			lcn += delta;
			list.push([on ? lcn : -1, count]);
			at += 1 + ln + on;
		}
		return { vcn: Number(v.getBigUint64(a.at + 16, true)), list };
	};
	const readRuns = async (extents, offset, length) => {
		const out = new Uint8Array(length);
		let position = 0;
		for (const extent of extents.sort((a, b) => a.vcn - b.vcn)) {
			for (const [lcn, count] of extent.list) {
				const bytes = count * cluster, from = Math.max(offset, position), to = Math.min(offset + length, position + bytes);
				if (to > from && lcn >= 0) out.set(await disk(MIB + lcn * cluster + from - position, to - from), from - offset);
				position += bytes;
			}
		}
		return out;
	};
	// $MFT itself, including extension records when it is fragmented.
	const first = fix(await disk(mftAt, size));
	const mft = [];
	let mftSize = 0;
	for (const a of attributes(first)) if (a.type === 0x80 && !a.name) { mft.push(runs(first, a)); mftSize = Number(first.getBigUint64(a.at + 48, true)); }
	const covered = () => mft.reduce((sum, e) => sum + e.list.reduce((s, [, c]) => s + c, 0), 0) * cluster;
	for (let id = 1; id < 64 && covered() < mftSize; id++) {
		const v = fix(await readRuns(mft, id * size, size));
		if (v && v.getUint32(32, true) === 0 && v.getUint16(38, true)) for (const a of attributes(v)) if (a.type === 0x80 && !a.name) mft.push(runs(v, a));
	}
	const total = Math.floor(Math.min(mftSize, covered()) / size);
	const files = new Map(), extensions = new Map();
	for (let id = 0; id < total; id += 4096) {
		const n = Math.min(4096, total - id), block = await readRuns(mft, id * size, n * size);
		for (let i = 0; i < n; i++) {
			const v = fix(block.subarray(i * size, (i + 1) * size));
			if (!v || !(v.getUint16(22, true) & 1)) continue;
			const owner = v.getUint32(32, true);
			const target = owner || id + i;
			if (owner) { if (!extensions.has(owner)) extensions.set(owner, []); extensions.get(owner).push(id + i); }
			const entry = files.get(target) ?? { names: [], size: 0, mtime: 0 };
			for (const a of attributes(v)) {
				if (a.type === 0x10) entry.mtime = Number(v.getBigUint64(a.at + v.getUint16(a.at + 20, true) + 8, true) / 10000n) - 11644473600000;
				if (a.type === 0x30) {
					const b = a.at + v.getUint16(a.at + 20, true);
					if (v.getUint8(b + 65) === 2) continue;
					let text = "";
					for (let k = 0; k < v.getUint8(b + 64); k++) text += String.fromCharCode(v.getUint16(b + 66 + k * 2, true));
					entry.names.push([v.getUint32(b, true), text]);
				}
				if (a.type === 0x80 && !a.name && (a.resident || !v.getUint32(a.at + 16, true))) entry.size = a.resident ? v.getUint32(a.at + 16, true) : Number(v.getBigUint64(a.at + 48, true));
				if (a.type === 0x80 && a.name === "WofCompressedData") entry.wof = true;
			}
			files.set(target, entry);
		}
	}
	const pathOf = ([parent, text], depth = 0) => parent === 5 || depth > 40 ? "/" + text : pathOf(files.get(parent)?.names[0] ?? [5, "?"], depth + 1) + "/" + text;
	const paths = new Map();
	for (const [id, entry] of files) for (const label of entry.names) paths.set(pathOf(label).toLowerCase(), [id, pathOf(label)]);
	const extentsOf = async (id) => {
		const extents = [];
		for (const record of [id, ...(extensions.get(id) ?? [])]) {
			const v = fix(await readRuns(mft, record * size, size));
			for (const a of attributes(v)) if (a.type === 0x80 && !a.name) {
				if (a.flags & 0x40ff) return { error: "compressed or encrypted data" };
				if (a.resident) return { inline: new Uint8Array(v.buffer, a.at + v.getUint16(a.at + 20, true), v.getUint32(a.at + 16, true)) };
				extents.push(runs(v, a));
			}
		}
		return { extents };
	};
	window.__ntfs = {
		find: (pattern) => {
			const expression = new RegExp(pattern, "i");
			return [...paths.values()].filter(([, p]) => expression.test(p)).slice(0, 4000)
				.map(([id, p]) => ({ path: p, size: files.get(id).size, mtime: new Date(files.get(id).mtime).toISOString() }));
		},
		open: async (p) => {
			const hit = paths.get(p.toLowerCase());
			if (!hit) return { error: "not found" };
			if (files.get(hit[0]).wof) return { error: "WOF-compressed" };
			const { error } = await extentsOf(hit[0]);
			return error ? { error } : { size: files.get(hit[0]).size };
		},
		patch: async (p, offset, before, after) => {
			const hit = paths.get(p.toLowerCase());
			if (!hit) return "not found";
			const { error, inline, extents } = await extentsOf(hit[0]);
			if (error || inline) return error ?? "resident file, not supported";
			const parse = (text) => Uint8Array.from(text.match(/../g), (x) => parseInt(x, 16));
			const old = parse(before), fresh = parse(after), now = await readRuns(extents, offset, old.length);
			if (offset + old.length > files.get(hit[0]).size || now.some((b, i) => b !== old[i])) return `refused: found ${[...now].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
			for (let i = 0; i < fresh.length; i++) {
				let position = 0;
				for (const [lcn, count] of extents.sort((a, b) => a.vcn - b.vcn).flatMap((e) => e.list)) {
					const at = offset + i - position;
					if (at >= 0 && at < count * cluster) {
						const absolute = MIB + lcn * cluster + at, index = Math.floor(absolute / MIB);
						const bytes = (await chunk(index)).slice();
						bytes[absolute % MIB] = fresh[i];
						await new Promise((resolve, reject) => {
							const tx = db.transaction("chunks", "readwrite");
							tx.objectStore("chunks").put({ index, data: bytes.buffer });
							tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
						});
						cache.set(index, bytes);
					}
					position += count * cluster;
				}
			}
			return "written";
		},
		read: async (p, offset, length) => {
			const id = paths.get(p.toLowerCase())[0], n = Math.min(length, files.get(id).size - offset);
			const { extents, inline } = await extentsOf(id);
			const bytes = inline ? inline.slice(offset, offset + n) : await readRuns(extents, offset, n);
			let text = "";
			for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
			return btoa(text);
		},
	};
	return total;
}
