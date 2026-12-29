// live-probe.mjs --eval kernel-state.js : processes, threads and drivers of a
// running Windows 11 24H2/25H2 (26100/26200) guest. Offsets are from the
// public ntkrnlmp.pdb 6765ABB4477B954A2F537F8F741EC02E1 (25H2 nano11 build).
const K = { list: 0xf05410, modules: 0xef4e50, prcbs: 0xfc7c40, bugcheck: 0xf45f20 };
const base = await (async () => {
	for (let n = 0; n < 400; n++) {
		const s = api.state();
		if (s.rip > 0xfffff80000000000n) {
			const image = api.image(s.rip);
			if (image?.name === "ntkrnlmp.pdb") return image.base;
		}
		await new Promise((r) => setTimeout(r, 5));
	}
	return api.images.find((i) => i.name === "ntkrnlmp.pdb")?.base ?? null;
})();
if (!base) return { error: "ntoskrnl base not found" };
const hex = (v) => (v === null ? null : "0x" + v.toString(16));
const u8 = (at) => api.bytes(at, 1)?.[0] ?? null;
const ascii = (at, n) => { const b = api.bytes(at, n); if (!b) return null; let s = ""; for (const c of b) { if (!c) break; s += String.fromCharCode(c); } return s; };
const ustr = (at) => { const n = api.u32(at) & 0xffff; const p = api.u64(at + 8n); if (!p || !n || n > 512) return null; const b = api.bytes(p, n); return b ? new TextDecoder("utf-16le").decode(b) : null; };
const REASON = ["Executive", "FreePage", "PageIn", "PoolAllocation", "DelayExecution", "Suspended", "UserRequest", "WrExecutive", "WrFreePage", "WrPageIn", "WrPoolAllocation", "WrDelayExecution", "WrSuspended", "WrUserRequest", "WrEventPair", "WrQueue", "WrLpcReceive", "WrLpcReply", "WrVirtualMemory", "WrPageOut", "WrRendezvous", "WrKeyedEvent", "WrTerminated", "WrProcessInSwap", "WrCpuRateControl", "WrCalloutStack", "WrKernel", "WrResource", "WrPushLock", "WrMutex", "WrQuantumEnd", "WrDispatchInt", "WrPreempted", "WrYieldExecution", "WrFastMutex", "WrGuardedMutex", "WrRundown", "WrAlertByThreadId", "WrDeferredPreempt", "WrPhysicalFault", "WrIoRing", "WrMdlCache", "WrRcu"];
const STATE = ["Initialized", "Ready", "Running", "Standby", "Terminated", "Waiting", "Transition", "DeferredReady", "GateWait", "WaitProcessInSwap"];
const modules = [];
for (let n = api.u64(base + BigInt(K.modules)), i = 0; n && n !== base + BigInt(K.modules) && i < 400; i++, n = api.u64(n))
	modules.push({ name: ustr(n + 0x58n), base: api.u64(n + 0x30n), size: api.u32(n + 0x40n) });
const where = (rip) => {
	const m = modules.find((k) => rip >= k.base && rip < k.base + BigInt(k.size));
	return m ? `${m.name}+0x${(rip - m.base).toString(16)}` : null;
};
const processes = [];
const head = base + BigInt(K.list);
for (let n = api.u64(head), i = 0; n && n !== head && i < 200; i++, n = api.u64(n)) {
	const p = n - 0x1d8n;
	const threads = [];
	const th = p + 0x370n;
	for (let t = api.u64(th), j = 0; t && t !== th && j < 300; j++, t = api.u64(t)) {
		const e = t - 0x578n;
		const state = u8(e + 0x184n), reason = u8(e + 0x283n);
		const entry = { tid: Number(api.u64(e + 0x510n) ?? 0n), state: STATE[state] ?? state, reason: state === 5 ? REASON[reason] ?? reason : undefined,
			start: where(api.u64(e + 0x4e0n) ?? 0n) ?? undefined, switches: api.u32(e + 0x154n), waitTime: api.u32(e + 0x1b4n), prio: u8(e + 0xc3n),
			mode: u8(e + 0x187n), kt: api.u32(e + 0x28cn), ut: api.u32(e + 0x2dcn), ethread: hex(e) };
		if (window.__wmStacks && state !== 2) {
			// Kernel stack scan: every word that points into a driver image. An
			// over-approximation (stale frames survive), read top to bottom.
			const sp = api.u64(e + 0x58n), top = api.u64(e + 0x38n);
			const frames = [];
			if (sp && top && top > sp && top - sp < 0x8000n) {
				const bytes = api.bytes(sp, Number(top - sp));
				if (bytes) {
					const v = new DataView(bytes.buffer);
					for (let o = 0; o + 8 <= bytes.length && frames.length < 60; o += 8) {
						const w = where(v.getBigUint64(o, true));
						if (w) frames.push(w);
					}
				} else frames.push("(stack paged out)");
			}
			entry.stack = frames;
		}
		threads.push(entry);
	}
	const exit = api.u64(p + 0x5c0n);
	processes.push({ name: ascii(p + 0x338n, 15), pid: Number(api.u64(p + 0x1d0n) ?? 0n), exited: exit ? true : undefined,
		exitStatus: exit ? hex(api.u32(p + 0x554n)) : undefined, kernelTime: api.u32(p + 0x138n), userTime: api.u32(p + 0x140n), eprocess: hex(p), threads });
}
const bug = [0, 1, 2, 3, 4].map((i) => hex(api.u64(base + BigInt(K.bugcheck + i * 8))));
return { base: hex(base), bug, tick: api.u32(0xfffff78000000320n), modules: modules.map((m) => [m.name, hex(m.base), m.size]), processes };
