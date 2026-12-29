// live-probe.mjs --eval user-modules.js : user-mode modules of the processes in
// window.__wmWant (names) and the start address of each of their threads.
// Reads happen while the process's own page tables are loaded.
const want = window.__wmWant ?? ["winlogon.exe", "dwm.exe"];
let nt = null;
for (let n = 0; n < 800 && !nt; n++) { const s = api.state(); if (s.rip > 0xfffff80000000000n) api.image(s.rip); nt = api.images.find((i) => i.name === "ntkrnlmp.pdb"); if (!nt) await new Promise((r) => setTimeout(r, 3)); }
const text = (at, n) => { const b = api.bytes(at, n); if (!b) return ""; let s = ""; for (const c of b) { if (!c) break; s += String.fromCharCode(c); } return s; };
const head = nt.base + 0xf05410n, targets = [];
for (let n = api.u64(head), i = 0; n && n !== head && i < 200; i++, n = api.u64(n)) {
	const p = n - 0x1d8n, name = text(p + 0x338n, 15);
	if (!want.includes(name)) continue;
	const threads = [];
	for (let t = api.u64(p + 0x370n), j = 0; t && t !== p + 0x370n && j < 200; j++, t = api.u64(t))
		threads.push([Number(api.u64(t - 0x578n + 0x510n)), api.u64(t - 0x578n + 0x560n), api.u32(t - 0x578n + 0x28cn), api.u32(t - 0x578n + 0x2dcn)]);
	targets.push({ name, cr3: api.u64(p + 0x28n), peb: api.u64(p + 0x2e0n), threads });
}
const result = {};
for (let n = 0; n < 6000 && Object.keys(result).length < targets.length; n++) {
	await new Promise((r) => setTimeout(r, 2));
	const cr3 = api.state().cr3 & 0xffffffffff000n;
	for (const t of targets) {
		if (result[t.name] || (t.cr3 & 0xffffffffff000n) !== cr3) continue;
		const ldr = api.u64(t.peb + 0x18n);
		if (!ldr) continue;
		const mods = [];
		for (let e = api.u64(ldr + 0x10n), i = 0; e && e !== ldr + 0x10n && i < 250; i++, e = api.u64(e)) {
			const length = (api.u32(e + 0x58n) ?? 0) & 0xffff, pointer = api.u64(e + 0x60n);
			const raw = pointer && length && length < 512 ? api.bytes(pointer, length) : null;
			mods.push({ base: api.u64(e + 0x30n), size: api.u32(e + 0x40n), name: raw ? new TextDecoder("utf-16le").decode(raw) : "?" });
		}
		if (mods.length < 3) continue;
		result[t.name] = {
			modules: mods.map((m) => `${m.name}@${(m.base ?? 0n).toString(16)}`),
			threads: t.threads.map(([tid, start, kt, ut]) => { const m = mods.find((k) => k.base && start >= k.base && start < k.base + BigInt(k.size)); return `${tid} kt=${kt} ut=${ut} ${m ? m.name + "+0x" + (start - m.base).toString(16) : "0x" + start.toString(16)}`; }),
		};
	}
}
return result;
