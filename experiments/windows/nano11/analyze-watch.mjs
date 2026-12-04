#!/usr/bin/env node
/**
 * Decode a run-fat.mjs `watch-final.json` (the WM-WATCH-RIP ring) into an
 * ordered, named sequence of ntoskrnl sites for the Windows 11 25H2 HAL
 * deadlock. This is analysis only: it reads the JSON the instrumented v64
 * core wrote from guest memory and prints what the HAL did, it does not boot
 * anything.
 *
 * Usage:
 *   node experiments/windows/nano11/analyze-watch.mjs /path/to/watch-final.json
 *
 * The core matches a fixed set of ntoskrnl RVAs on their low 16 bits. That is
 * ambiguous (several RVAs share a low half-word), so this script first votes
 * for the KASLR base `rip - rva` over all hits that could be a known site; the
 * image base is 64 KiB aligned in every observed 25H2/24H2 boot, which makes
 * the winning base unambiguous. Hits are then printed oldest-first with the
 * exact RVA (`rip - base`) so an unexpected RVA is visible instead of being
 * silently relabelled, and repeated sites are collapsed.
 */

import { readFileSync } from "node:fs";

// Full ntoskrnl RVA -> { name, fields: [[label, hit field], ...] }.
const SITES = new Map(Object.entries({
	// HalpLookupDevice: rcx=id, rdx=required flags, r8=forbidden flags,
	// r9=extra test mask, extra=5th stack argument.
	"0x5448b0": {
		name: "HalpLookupDevice",
		fields: [["id", "rcx"], ["req", "rdx"], ["forbid", "r8"], ["extraMask", "r9"], ["arg5", "extra"]],
	},
	// HalpAddDeviceDescriptor (HalpDeviceList insert); entry fields at
	// +0xe4 id, +0xe0 flags.
	"0x55d78c": { name: "HalpAddDeviceDescriptor", fields: [["descriptorId", "extra"]] },
	"0x55d9c7": { name: "entry->Id = rax", fields: [["id", "rax"], ["entry", "extra"]] },
	"0x55d99d": { name: "entry->Flags = rax", fields: [["flags", "rax"], ["entry", "extra"]] },
	"0x55da7c": { name: "HalpDeviceList.Count++", fields: [["entry", "extra"]] },
	"0x55da82": { name: "entry->Flink = &head", fields: [["entry", "extra"]] },
	"0x55da85": { name: "entry->Blink = oldTail", fields: [["oldTail", "rax"], ["entry", "extra"]] },
	"0x55da89": { name: "oldTail->Flink = entry", fields: [["oldTail", "rax"], ["entry", "extra"]] },
	"0x55da8c": { name: "head->Blink = entry", fields: [["entry", "extra"]] },
	"0x544cf2": { name: "HalpRequestDevice: state |= 0x10", fields: [["device", "extra"]] },
	"0x544581": { name: "HalpRequestDevice: state &= ~0x400", fields: [["device", "rbx"]] },
	"0x539190": { name: "phase = 0x14 (primary device NULL)", fields: [] },
	"0x5449c9": { name: "HalpLookupDevice return", fields: [["result", "rdx"]] },
	"0x55c75d": { name: "HPET timer builder gate (0x55c720) status", fields: [["status", "rax"]] },
	"0x55e87c": { name: "id-5 builder gate status", fields: [["status", "rax"]] },
	"0x54451a": { name: "HalpTimerInitializeClock: flags 0x50 passed, wait", fields: [["device", "rbx"]] },
	"0x54453f": { name: "HalpTimerInitializeClock: wait failed", fields: [["status", "rax"]] },
	"0x544577": { name: "HalpTimerInitializeClock: poll timed out, load state", fields: [["device", "rbx"]] },
	"0x54457d": { name: "HalpRequestDevice: state & 0x10?", fields: [["state", "rax"], ["device", "rbx"]] },
	"0x5445b2": { name: "HalpRequestDevice: status = 0xc0000001", fields: [["device", "rbx"]] },
	"0x5394fd": { name: "status = 0xc0000001", fields: [] },
	"0x55dba0": { name: "sequence phase 1: first builder", fields: [] },
	"0x55df68": { name: "HPET descriptor builder", fields: [] },
	"0x55d650": { name: "HalpAcpiGetTable(signature)", fields: [["signature", "rcx"]] },
	"0x55d671": { name: "HalpAcpiGetTable return", fields: [["result", "rax"]] },
	"0x4f9280": { name: "KeBugCheckEx", fields: [["code", "rcx"], ["p2", "rdx"], ["return", "extra"]] },
	"0x7d7cd8": { name: "device config: state |= 0x10 (pageable)", fields: [] },
	"0x7d7cd3": { name: "device config: before state |= 0x10", fields: [] },
	"0xa7b36e": { name: "device config: Type query marks device", fields: [] },
	"0xa7b35d": { name: "device config: before Type query", fields: [] },
	"0x537eab": { name: "phase-0xE callback call", fields: [] },
	"0x537eb0": { name: "phase-0xE callback return", fields: [["status", "rax"]] },
	"0x537deb": { name: "HAL request wait", fields: [] },
	"0x537df0": { name: "HAL request wait", fields: [] },
}));

const path = process.argv[2];
if (!path) {
	console.error("usage: analyze-watch.mjs <watch-final.json>");
	process.exit(2);
}
const watch = JSON.parse(readFileSync(path, "utf8"));
const hits = watch.hits ?? [];

const asBig = (value) => {
	try {
		return BigInt(value);
	} catch {
		return 0n;
	}
};
const hex = (value) => "0x" + asBig(value).toString(16);

// Vote for the image base: only a hit whose rip is (some known RVA + a
// 64 KiB aligned base) counts. False low-16 matches land on other bases.
const byLow = new Map();
for (const [rva] of SITES) {
	const low = Number(BigInt(rva) & 0xffffn);
	if (!byLow.has(low)) byLow.set(low, []);
	byLow.get(low).push(BigInt(rva));
}
const votes = new Map();
const kernelHits = hits.filter((hit) => asBig(hit.rip) >= 0xffff_8000_0000_0000n);
for (const hit of kernelHits) {
	const rip = asBig(hit.rip);
	const low = Number(rip & 0xffffn);
	for (const rva of byLow.get(low) ?? []) {
		const base = rip - rva;
		if ((base & 0xffffn) !== 0n) continue;
		if (base < 0xffff_0000_0000_0000n) continue;
		votes.set(base.toString(), (votes.get(base.toString()) ?? 0) + 1);
	}
}
const ranked = [...votes].sort((a, b) => b[1] - a[1]);
const base = ranked.length ? BigInt(ranked[0][0]) : null;
console.log(`WM-WATCH-RIP: ${watch.count} hit(s) in the ring`);
if (base === null) {
	console.log("no 64 KiB aligned ntoskrnl base could be voted from the hits");
	process.exit(1);
}
console.log(`voted kernel base ${hex(base)} (${ranked[0][1]}/${watch.count} hits; next ${ranked[1] ? `${hex(BigInt(ranked[1][0]))} ${ranked[1][1]}` : "none"})`);

// Oldest first for readability.
const ordered = [...kernelHits].reverse();
const counts = new Map();
const collisions = new Map();
let previousLine = null;
let repeats = 0;
const flush = () => {
	if (previousLine) console.log(previousLine + (repeats > 0 ? ` (x${repeats + 1})` : ""));
};
for (const hit of ordered) {
	const rip = asBig(hit.rip);
	const baseHit = rip - base;
	const rva = "0x" + baseHit.toString(16);
	const site = SITES.get(rva);
	if (!site) {
		// A different ntoskrnl RVA whose low 16 bits matched the watch list;
		// count it separately instead of mixing it into the HAL sequence.
		collisions.set(rva, (collisions.get(rva) ?? 0) + 1);
		continue;
	}
	const fields = site.fields
		.map(([label, key]) => `${label}=${hex(hit[key] ?? hit.id)}`)
		.join(" ");
	const line = `  ${rva.padEnd(10)} ${site.name}${fields ? " " + fields : ""}`;
	counts.set(site.name, (counts.get(site.name) ?? 0) + 1);
	if (line === previousLine) {
		repeats++;
	} else {
		flush();
		previousLine = line;
		repeats = 0;
	}
}
flush();

console.log("\ncounts:");
for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) {
	console.log(`  ${String(count).padStart(6)}  ${name}`);
}
if (collisions.size) {
	console.log("\nlow-16 collisions at other RVAs (not in the site table):");
	for (const [rva, count] of [...collisions].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
		console.log(`  ${String(count).padStart(6)}  RVA ${rva}`);
	}
}
