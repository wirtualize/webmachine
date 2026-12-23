#!/usr/bin/env node
/**
 * Inspect a guest that run-fat.mjs is running (start it with --cdp PORT).
 *
 *   node experiments/windows/nano11/live-probe.mjs --cdp 9333 [--ms 5000] [--shot out.png] [--json out.json]
 *   node experiments/windows/nano11/live-probe.mjs --cdp 9333 --eval script.js   (function body, `api` in scope)
 *
 * The default probe samples the architectural state every few milliseconds
 * between v64's scheduler slices (no per-instruction hook, so it does not slow
 * the guest), attributes kernel RIPs to a loaded PE image by scanning back for
 * its header, and reports the per-core counters and the disk traffic over the
 * sampling window. A RIP sampled at a slice boundary is biased towards block
 * exits; it is a location histogram, not an instruction profile.
 */
import { readFileSync, writeFileSync } from "node:fs";

const { chromium } = await import("playwright").catch(() => import("@playwright/test"));
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${args.cdp ?? 9333}`);
const page = browser.contexts()[0].pages().find((p) => p.url().includes("windows.html"));
if (!page) throw new Error("no windows.html page behind this CDP port");

/** Installed once per page as window.__wmApi. */
function install() {
	if (window.__wmApi) return;
	const wrapper = window.machine.emulator;
	const v86 = wrapper.v86 ?? wrapper;
	const cpu = v86.cpu;
	const x = cpu.wm.exports;
	const view = () => new DataView(cpu.wasm_memory.buffer);
	const pair = (v, lo, hi) => (BigInt(v.getUint32(hi, true)) << 32n) | BigInt(v.getUint32(lo, true));
	const api = {
		cpu, x,
		state() {
			const v = view();
			const gpr = (r) => r < 8 ? pair(v, 64 + r * 4, 1360 + r * 4) : pair(v, 1424 + (r - 8) * 4, 1360 + r * 4);
			return {
				rip: pair(v, 556, 1584), cpl: v.getUint8(612), halted: v.getUint8(616),
				cr3: pair(v, 580 + 12, 1600 + 12), cr2: pair(v, 580 + 8, 1600 + 8),
				cr8: v.getUint8(1752), flags: v.getUint32(120, true), rsp: gpr(4), gpr,
			};
		},
		bytes(at, length) {
			const out = new Uint8Array(length);
			for (let o = 0; o < length;) {
				const address = at + BigInt(o);
				const room = Math.min(64, length - o, 4096 - Number(address & 0xfffn));
				const pointer = x.wm_read_virt(address);
				if (!x.wm_last_virt_phys()) return null;
				out.set(new Uint8Array(cpu.wasm_memory.buffer, pointer, room), o);
				o += room;
			}
			return out;
		},
		u64(at) { const b = api.bytes(at, 8); return b ? new DataView(b.buffer).getBigUint64(0, true) : null; },
		u32(at) { const b = api.bytes(at, 4); return b ? new DataView(b.buffer).getUint32(0, true) : null; },
		images: [],
		/** The PE image that contains a kernel address: {base, size, name}. */
		image(rip) {
			const known = api.images.find((i) => rip >= i.base && rip < i.base + BigInt(i.size));
			if (known) return known;
			for (let base = rip & ~0xfffn, n = 0; n < 0x1400; n++, base -= 0x1000n) {
				const head = api.bytes(base, 64);
				if (!head || head[0] !== 0x4d || head[1] !== 0x5a) continue;
				const lfanew = new DataView(head.buffer).getUint32(60, true);
				if (lfanew > 0x400 || api.u32(base + BigInt(lfanew)) !== 0x4550) continue;
				const size = api.u32(base + BigInt(lfanew + 0x50));
				if (rip >= base + BigInt(size)) return null;
				let name = null;
				// CodeView debug directory: the PDB name identifies the driver.
				const dir = api.u32(base + BigInt(lfanew + 0x18 + 0x70 + 6 * 8));
				for (let e = 0; dir && e < 6 && !name; e++) {
					const type = api.u32(base + BigInt(dir + e * 28 + 12));
					const rva = api.u32(base + BigInt(dir + e * 28 + 20));
					if (type !== 2 || !rva) continue;
					const cv = api.bytes(base + BigInt(rva), 88);
					if (!cv) break;
					let text = "";
					for (let k = 24; k < 88 && cv[k]; k++) text += String.fromCharCode(cv[k]);
					const guid = Array.from(cv.slice(4, 20), (b) => b.toString(16).padStart(2, "0")).join("");
					name = text.split("\\").pop();
					api.pdb = { ...(api.pdb ?? {}), [name]: { guid, age: cv[20] } };
				}
				const image = { base, size, name: name ?? "0x" + base.toString(16) };
				api.images.push(image);
				return image;
			}
			return null;
		},
		where(rip) {
			if (rip < 0x800000000000n) return "user:0x" + rip.toString(16);
			const image = api.image(rip);
			return image ? `${image.name}+0x${(rip - image.base).toString(16)}` : "0x" + rip.toString(16);
		},
		disk: null,
	};
	// Count the disk traffic at the block-backend boundary.
	const queue = [window.machine];
	const seen = new Set();
	while (queue.length && !api.disk) {
		const o = queue.shift();
		if (!o || typeof o !== "object" || seen.has(o) || ArrayBuffer.isView(o) || seen.size > 3000) continue;
		seen.add(o);
		if (o.dirty instanceof Map && typeof o.get === "function" && typeof o.set === "function") {
			const s = { reads: 0, readBytes: 0, writes: 0, writeBytes: 0, last: [] };
			for (const [name, count, bytes] of [["get", "reads", "readBytes"], ["set", "writes", "writeBytes"]]) {
				const original = o[name].bind(o);
				o[name] = (offset, arg, ...rest) => {
					const length = typeof arg === "number" ? arg : arg?.byteLength ?? 0;
					s[count]++; s[bytes] += length;
					s.last.push([name, offset, length]);
					if (s.last.length > 64) s.last.shift();
					return original(offset, arg, ...rest);
				};
			}
			api.disk = s;
			break;
		}
		if (o === window.machine || o.constructor === Object || Array.isArray(o)) queue.push(...Object.values(o));
		else if (seen.size < 400) queue.push(...Object.values(o));
	}
	window.__wmApi = api;
}
await page.evaluate(install);

if (args.eval) {
	const body = readFileSync(args.eval, "utf8");
	const result = await page.evaluate(`(async () => { const api = window.__wmApi; ${body} })()`);
	console.log(typeof result === "string" ? result : JSON.stringify(result, null, 1));
} else {
	const result = await page.evaluate(async (ms) => {
		const api = window.__wmApi;
		const cores = () => api.cpu.get_diagnostics().cores.map((c) => ({
			state: c.state, retired: c.retired_instructions, faults: c.faults, halts: c.halt_count,
			runtimeMs: Math.round(c.runtime_ms), ipiSent: c.ipi_sent, ipiReceived: c.ipi_received,
			irr: c.apic_irr, isr: c.apic_isr, tpr: c.apic_tpr, intr: c.interrupts_enabled, ip: c.linear_ip, cs: c.cs,
		}));
		const before = cores();
		const disk0 = api.disk ? { ...api.disk, last: undefined } : null;
		const places = {}, cr3s = {}, tprs = {};
		let samples = 0, user = 0, halted = 0;
		const t0 = performance.now();
		while (performance.now() - t0 < ms) {
			await new Promise((r) => setTimeout(r, 4));
			const s = api.state();
			samples++;
			if (s.halted) { halted++; continue; }
			if (s.cpl === 3) user++;
			const place = api.where(s.rip);
			places[place] = (places[place] ?? 0) + 1;
			const cr3 = "0x" + s.cr3.toString(16); cr3s[cr3] = (cr3s[cr3] ?? 0) + 1;
			tprs[s.cr8] = (tprs[s.cr8] ?? 0) + 1;
		}
		const wall = performance.now() - t0;
		const after = cores();
		const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
		return {
			uptimeMs: Math.round(window.machine.stats().uptimeMs), wallMs: Math.round(wall),
			execution: api.cpu.get_diagnostics().execution, samples, user, halted,
			cores: after.map((c, i) => ({ ...c, dRetired: c.retired - before[i].retired, dFaults: c.faults - before[i].faults,
				dHalts: c.halts - before[i].halts, dRuntimeMs: c.runtimeMs - before[i].runtimeMs, dIpiSent: c.ipiSent - before[i].ipiSent })),
			disk: api.disk && { ...api.disk, last: api.disk.last.slice(-8), dReads: api.disk.reads - disk0.reads, dReadBytes: api.disk.readBytes - disk0.readBytes,
				dWrites: api.disk.writes - disk0.writes, dWriteBytes: api.disk.writeBytes - disk0.writeBytes },
			places: top(places, 40), cr3s: top(cr3s, 12), cr8: tprs,
			images: api.images.map((i) => [i.name, "0x" + i.base.toString(16), i.size]), pdb: api.pdb,
		};
	}, Number(args.ms ?? 5000));
	if (args.json) writeFileSync(args.json, JSON.stringify(result, null, 1) + "\n");
	console.log(JSON.stringify(result));
}
if (args.shot) {
	const data = await page.evaluate(() => window.machine.screenshot());
	writeFileSync(args.shot, Buffer.from(data.split(",")[1], "base64"));
}
await browser.close(); // disconnects from the CDP session only
process.exit(0);
