// Confirmed, triaged divergences of v64 bc033e2 from the reference: the
// expected failures of the gate.
//
// An entry excuses nothing by name. `claims(d)` returns, for the case at hand,
// the fields v64's mistake changes, each with a predicate that says which
// wrong value it produces: the exact one where it can be computed from the
// input (lib/f80.mjs models v64's own arithmetic), else a bound the mechanism
// gives. A field without a claim, or with another value, fails the gate; so do
// registers and memory the instruction does not write. lib/self-test.mjs
// corrupts the excused and other fields of every entry to prove it.
// known-divergences.json holds a minimal case of each, replayed by the gate
// against the recorded wrong values. An entry whose case agrees fails too, so
// a fix (or a pin update) has to remove it.
//
// verdict: "v64"       contradicts the Intel SDM
//          "hardware"  the SDM is silent; differs from the processor
// severity: what it can do to a guest. patch: the candidate fix.
// fixed_only: v64's results are not predictable, so such inputs are not
// generated: only the recorded case is checked, for exactly its values.
import fs from "node:fs";
import { Record } from "./lib/batch.mjs";
import { FLAG, L } from "./lib/layout.mjs";
import { decode, load, low_address } from "./lib/decode.mjs";
import * as F from "./lib/f80.mjs";

const value = (hex) => BigInt("0x" + hex);
/** The predicates of claims: (actual, expected) as the comparison prints them */
const is = (wanted) => (actual) => actual === wanted;
const bit_set = (actual) => value(actual) !== 0n, bit_clear = (actual) => value(actual) === 0n;
const any_bit = () => true;                          // (a flag has one other value: agreement)

const st_hex = (record, i) => {
	const at = Record.st(i);
	return (BigInt(record.view.getUint16(at + 8, true)) << 64n | record.view.getBigUint64(at, true)).toString(16).padStart(20, "0");
};
const st = (record, i) => F.f80(st_hex(record, i));
const filled = (record, i) => ((record.ftw >> ((((record.fsw >> 11) & 7) + i) & 7)) & 1) === 1;
/** What fpu_get_sti returns: the register, or its default NaN for an empty one */
const operand = (record, i) => (filled(record, i) ? st(record, i) : F.STACK_NAN);
const hex = (v, digits) => BigInt(v).toString(16).padStart(digits, "0");

/** The window's 8-byte fields as { name, address } */
const MEMORY = [[L.WIN_A_OFFSET, L.WIN_A_SIZE], [L.WIN_B_OFFSET, L.WIN_B_SIZE]].flatMap(([from, size]) =>
	Array.from({ length: size / 8 }, (_, i) => { const address = L.WINDOW_LOW + from + i * 8; return { name: `[${address.toString(16)}]`, address }; }));
/** Memory, the x87 stack and the tags as they were: the instruction had no effect */
const unchanged = (input, { memory = true, x87 = true } = {}) => ({
	...(memory ? Object.fromEntries(MEMORY.map(({ name, address }) => [name, is(hex(load(input, address, 8), 16))])) : {}),
	...(x87 ? {
		"fsw.TOP": is(hex(input.fsw & 0x3800, 1)), ftw: is(hex(input.ftw, 2)),
		...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((i) => ["st" + i, is(st_hex(input, i))])),
	} : {}),
});
/** v64 delivers #MF at the FWAIT that ends the case, the processor does not; or the other way round */
const DELIVERED = { vector: is("16"), "rflags.RF": bit_set, "fsw.ES": bit_set, "fsw.B": bit_set };
const NOT_DELIVERED = { vector: is("-1"), "rflags.RF": bit_clear, "fsw.ES": bit_clear, "fsw.B": bit_clear };

const X87 = /^f/;
/** The memory operand of an x87 instruction as its size in bytes, 0 for none */
const x87_bytes = (name) => Number(/ m(16|32|64|80)$/.exec(name)?.[1] ?? (/^fbs?t?ld$|^fbstp$/.test(name) ? 80 : 0)) / 8;
/** The NaNs v64 may pick: an operand's, quieted, or a default one */
function nan_results(d) {
	const list = [F.STACK_NAN, F.DEFAULT];
	for (let i = 0; i < 8; i++) { const x = operand(d.input, i); if (F.is_nan(x)) list.push(F.quiet(x)); }
	const size = x87_bytes(d.name);
	if (size === 4 || size === 8) {
		const v = load(d.input, decode(d.bytes, d.input, d.address).ea, size);
		if (v !== null) {
			const [fraction, width] = size === 4 ? [23n, 8n] : [52n, 11n], ones = (1n << width) - 1n;
			if ((v >> fraction & ones) === ones) list.push({ s: Number(v >> fraction + width), e: 0x7fff, m: (3n << 62n) | (v & ((1n << fraction) - 1n)) << (63n - fraction) });
		}
	}
	return new Set(list.map(F.hex80));
}
const some_nan = (d) => { const set = nan_results(d); return (actual) => set.has(actual); };
/** Bits of the status word, as v64 leaves them */
const status = (word) => Object.fromEntries(Object.entries({ IE: 1, DE: 2, ZE: 4, OE: 8, UE: 16, PE: 32, SF: 64, C0: 256, C1: 512, C2: 1024, C3: 0x4000 })
	.map(([name, bit]) => ["fsw." + name, is(hex(word & bit, 1))]));
/** C0, C1, C2, C3 of the input, and its sticky flags with `flags` */
const sticky = (input, flags) => (input.fsw & 0x477f) | flags | (flags & 64 ? 1 : 0);
const stack_fault = (input, ...registers) => (registers.every((i) => filled(input, i)) ? 0 : 0x41);

/** fpu_fprem: divide, round to an integer, multiply, subtract */
function fprem(d) {
	const { input } = d, a = operand(input, 0), b = operand(input, 1), nearest = d.name === "fprem1";
	const empty = stack_fault(input, 0, 1), math = new F.Arithmetic(input.fcw);
	if (F.is_zero(b)) return { st0: is(F.hex80(F.STACK_NAN)), ...status(sticky(input, empty | (F.is_zero(a) ? F.IE : F.ZE))) };
	if (F.is_nan(a) || F.is_nan(b)) return { st0: some_nan(d), "fsw.IE": any_bit, "fsw.SF": any_bit, "fsw.PE": bit_set, "fsw.OE": bit_set, "fsw.UE": bit_set, "fsw.C0": any_bit, "fsw.C2": any_bit, "fsw.C3": any_bit };
	// (the exponents are compared as logarithms in binary64, for their flags alone)
	const logs = [math.binary64(a), math.binary64(b)];
	if (logs.every(F.is_zero) || logs.every((x) => F.is_inf(x) && !x.s)) math.flags |= F.IE;      // inf - inf
	const quotient = math.integral(math.div(a, b), nearest ? undefined : 3);
	const result = math.sub(a, math.mul(b, quotient));
	let q = F.to_integer(quotient);
	if (q === null || q < -(1n << 31n) || q >= 1n << 31n) { q = 0n; math.flags |= F.IE; }
	const word = (sticky(input, empty | math.flags) & ~0x4700) | (q & 1n ? 0x200 : 0) | (q & 2n ? 0x4000 : 0) | (q & 4n ? 0x100 : 0);
	// the logarithms' difference may be inexact by itself
	return { st0: is(F.hex80(result)), ...status(word), "fsw.PE": any_bit };
}
/** F80::scale: multiply by 2^trunc(ST1) as a binary64 value */
function fscale(d) {
	const { input } = d, a = operand(input, 0), b = operand(input, 1), math = new F.Arithmetic(input.fcw);
	if (F.is_nan(a) || F.is_nan(b)) {
		// (the scale goes through binary64, and with it a NaN there)
		const chosen = some_nan(d), narrow = F.is_nan(b) ? F.hex80({ ...F.quiet(b), m: F.quiet(b).m & ~0x7ffn }) : null;
		if (!F.is_nan(b)) { const count = math.integral(b, 3), n = F.to_integer(count); if (n === null || n < -1022n || n > 1023n) math.binary64(count); }
		return { st0: (actual) => chosen(actual) || actual === narrow, "fsw.IE": any_bit, "fsw.PE": any_bit, "fsw.OE": is(hex((input.fsw | math.flags) & 8, 1)) };
	}
	const count = math.integral(b, 3), n = F.to_integer(count);
	let factor;
	if (n !== null && n >= -1022n && n <= 1023n) factor = { s: 0, e: 16383 + Number(n), m: 1n << 63n };
	else {
		math.binary64(count);
		factor = b.s ? (n === null || n < -1074n ? { s: 0, e: 0, m: 0n } : { s: 0, e: 16383 + Number(n), m: 1n << 63n }) : { s: 0, e: 0x7fff, m: 1n << 63n };
	}
	const result = math.mul(a, factor);
	return { st0: is(F.hex80(result)), ...status(sticky(input, math.flags)) };
}
/** fpu_fxtract: the exponent field and the bare significand, whatever ST0 is */
function fxtract(d) {
	const { input } = d, a = operand(input, 0), zero = F.is_zero(a);
	const full = filled(input, 7);
	const n = a.e - 16383, size = Math.abs(n).toString(2).length;
	const exponent = zero ? { s: 1, e: 0x7fff, m: 1n << 63n } : n === 0 ? { s: 0, e: 0, m: 0n } : { s: n < 0 ? 1 : 0, e: 16383 + size - 1, m: BigInt(Math.abs(n)) << BigInt(64 - size) };
	const significand = full ? F.STACK_NAN : zero ? a : { s: 0, e: 16383, m: a.m };
	const word = (sticky(input, stack_fault(input, 0) | (zero ? F.ZE : 0) | (full ? 0x41 : 0)) & ~0x200) | (full ? 0x200 : 0);
	return { st1: is(F.hex80(exponent)), st0: is(F.hex80(significand)), ...status(word) };
}
/** instr16_D9_5_reg's constants; two of them are divisions under the control word */
const LN_10 = F.f80("4000935d8dddaaa8b000"), LN_2 = F.f80("3ffeb17217f7d1cf7800");
function constant(d) {
	const math = new F.Arithmetic(d.input.fcw);
	const x = { fldpi: "4000c90fdaa22168c000", fldl2e: "3fffb8aa3b295c17f000", fldln2: "3ffeb17217f7d1cf7800" }[d.name] ?? F.hex80(d.name === "fldl2t" ? math.div(LN_10, LN_2) : math.div(LN_2, LN_10));
	return { ...(filled(d.input, 7) ? {} : { st0: is(x) }), "fsw.PE": is(hex((d.input.fsw | math.flags) & 32, 1)) };
}
const close = (x, y) => x.e !== 0x7fff && F.within(x, y, [{ scale: y, exponent: -50 }]);
/**
 * The transcendental functions go through binary64. The trigonometric ones
 * have the relative error of a few of its roundings, around the host's result.
 * F2XM1 and the logarithms can be further off, where a number near 1 is
 * rounded or subtracted; v64's steps are repeated here, and its result must
 * be theirs up to the last bits in which two implementations of pow and log
 * may differ. The sign is part of both comparisons.
 */
function transcendental({ input, name, expected }) {
	const x = st(input, 0), y = st(input, 1), math = new F.Arithmetic(input.fcw);
	const host = (i) => (actual) => close(F.f80(actual), st(expected, i));
	const model = (wanted) => (actual) => [st(expected, 0), ...wanted].some((w) => close(F.f80(actual), w));
	const logarithm = (v) => math.div(math.mul(y, F.from_number(Math.log(F.to_number(math.binary64(v))))), LN_2);
	const claims = {
		fsin: () => ({ st0: host(0) }), fcos: () => ({ st0: host(0) }), fsincos: () => ({ st0: host(0), st1: host(1) }), fptan: () => ({ st1: host(1) }), fpatan: () => ({ st0: host(0) }),
		fyl2x: () => ({ st0: model([logarithm(x)]) }),
		fyl2xp1: () => ({ st0: model([logarithm(math.sub(x, { ...F.ONE, s: 1 }))]) }),
		f2xm1: () => {
			const power = 2 ** F.to_number(math.binary64(x)), ulp = power < 1 ? 2 ** -53 : 2 ** -52;
			return { st0: model([power, power - ulp, power + ulp].map((p) => math.sub(F.from_number(p), F.ONE))) };
		},
	}[name];
	return claims ? { ...claims(), "fsw.PE": any_bit } : null;
}

/** The register an arithmetic x87 instruction writes, as the result names it (after its pops) */
function destination(d) {
	const at = d.bytes.findIndex((b) => b >= 0xd8 && b <= 0xdf), op = d.bytes[at], modrm = d.bytes[at + 1], i = modrm & 7;
	if (modrm < 0xc0 || (op !== 0xdc && op !== 0xde)) return "st0";
	return op === 0xdc ? "st" + i : "st" + ((i + 7) & 7);
}

/** CMPS and SCAS: RFLAGS after the last comparison before the fault */
function compared_flags(d) {
	const [, what, bits] = /(cmps|scas)(\d+)/.exec(d.name), size = Number(bits) / 8, delta = BigInt(d.input.rflags & 0x400 ? size : -size);
	const wrap = d.name.endsWith("a32") ? 32 : 64;
	if (BigInt.asUintN(wrap, d.input.gpr(7)) === BigInt.asUintN(wrap, d.actual.gpr(7))) return null;      // no iteration
	const element = (n) => load(d.input, BigInt.asUintN(wrap, d.actual.gpr(n) + delta), size);
	const N = BigInt(bits), a = what === "cmps" ? element(6) : BigInt.asUintN(Number(bits), d.input.gpr(0)), b = element(7);
	if (a === null || b === null) return null;
	const r = BigInt.asUintN(Number(bits), a - b);
	const parity = (Number(r & 0xffn).toString(2).replaceAll("0", "").length & 1) === 0;
	const set = { CF: a < b, PF: parity, AF: ((a ^ b ^ r) & 16n) !== 0n, ZF: r === 0n, SF: (r >> (N - 1n)) === 1n, OF: ((a ^ b) & (a ^ r)) >> (N - 1n) === 1n };
	return Object.fromEntries(Object.entries(set).map(([flag, on]) => ["rflags." + flag, is(hex(on ? FLAG[flag] : 0, 1))]));
}
/** VMASKMOV: v64 checks lane by lane, and a lane across the boundary faults at the page */
function masked_store_cr2(d) {
	const { op, v, w, l, ea } = decode(d.bytes, d.input, d.address), size = op >= 0x8c ? (w ? 8 : 4) : op & 1 ? 8 : 4;
	for (let lane = 0; lane < (l ? 32 : 16) / size; lane++) {
		const at = lane * size + size - 1;
		if (!(d.input.bytes[(at < 16 ? Record.xmm(v) : Record.ymm_high(v) - 16) + at] & 0x80)) continue;
		const first = ea + BigInt(lane * size), page = (first + BigInt(size - 1)) & ~4095n;
		if (low_address(page) !== L.WINDOW_LOW + L.WINDOW_SIZE) continue;
		return is(hex(first > page ? first : page, 16));
	}
	return null;
}
/** ENTER: each nested pointer as it was in memory before the first push */
function enter(d) {
	const claims = {}, rsp = d.input.gpr(4), rbp = d.input.gpr(5);
	for (let i = 1; i < (d.bytes[3] & 31); i++) {
		const v = load(d.input, rbp - BigInt(8 * i), 8);
		if (v !== null) claims[`[${low_address(rsp - BigInt(8 * (i + 1))).toString(16)}]`] = is(hex(v, 16));
	}
	return claims;
}

const recorded = (() => {
	try { return new Map(JSON.parse(fs.readFileSync(new URL("./known-divergences.json", import.meta.url), "utf8")).cases.map((c) => [c.id, c])); }
	catch { return new Map(); }
})();
/** The recorded case itself, with exactly the recorded wrong values */
const as_recorded = (id) => (d) => (d.id === id ? Object.fromEntries((recorded.get(id)?.differs ?? []).map((f) => [f.field, is(f.actual)])) : null);

export const KNOWN = [
	// ---- integer ----
	{
		id: "shrd16-count-16", title: "SHRD r/m16 by 16 returns the wrong CF", verdict: "v64", severity: "low",
		sdm: "SHRD: CF := BIT[DEST, COUNT - 1]; only COUNT > SIZE is undefined",
		source: "src/rust/x64/execute.rs, execute, 0x0FAC and 0x0FAD", patch: "0001-integer.patch", group: "shift",
		claims: (d) => {
			if (d.name !== "shrd16" && d.name !== "lock shrd16") return null;
			const by_cl = d.bytes.includes(0xad) && d.bytes[d.bytes.indexOf(0x0f) + 1] === 0xad, { rm, ea } = decode(d.bytes, d.input, d.address, by_cl ? 0 : 1);
			if (((by_cl ? Number(d.input.gpr(1) & 31n) : d.bytes.at(-1) & 31)) !== 16) return null;
			const destination = rm === undefined ? load(d.input, ea, 2) : d.input.gpr(rm);
			return destination === null ? null : { "rflags.CF": is(hex(destination & 1n, 1)) };
		},
	},
	{
		id: "enter-nested-overlap", title: "ENTER with nesting reads the old frame pointers before its first push", verdict: "v64", severity: "low",
		sdm: "ENTER: Push(RBP) precedes the loop that reads [RBP - 8 * i]",
		source: "src/rust/x64/execute.rs, execute, 0xC8", patch: "0001-integer.patch", group: "control",
		claims: (d) => (d.name === "enter/leave" && d.bytes[0] === 0xc8 ? enter(d) : null),
	},
	{
		id: "rep-a32-upper", title: "REP with a 67h prefix that completes no iteration (ECX = 0, or the first element faults): the processor clears bits 32-63 of RCX (for MOVS and STOS of the pointers too)", verdict: "hardware", severity: "low",
		sdm: "REP: the upper halves are not mentioned; with an iteration they are cleared, in v64 too",
		source: "src/rust/x64/execute.rs, string (returns before any register is written)", group: "strings",
		claims: (d) => {
			if (!/^rep.* a32$/.test(d.name) || ((d.input.gpr(1) & 0xffffffffn) !== 0n && d.expected.vector !== 14)) return null;
			return Object.fromEntries([["rcx", 1], ["rsi", 6], ["rdi", 7]].map(([name, n]) => [name, (actual, expected) => value(actual) === d.input.gpr(n) && value(expected) === (d.input.gpr(n) & 0xffffffffn)]));
		},
	},
	{
		id: "rep-compare-fault-flags", title: "a faulting REPE/REPNE CMPS or SCAS leaves the last comparison's flags in the pushed RFLAGS", verdict: "v64", severity: "low",
		sdm: "REP: \"the EFLAGS value is restored to the state prior to the execution of the instruction\"",
		source: "src/rust/x64/execute.rs, string (each iteration commits RFLAGS)", group: "strings",
		claims: (d) => (/^rep(ne)? (cmps|scas)/.test(d.name) && d.expected.vector === 14 && d.actual.vector === 14 ? compared_flags(d) : null),
	},
	// ---- MMX and SSE ----
	{
		id: "movntq-alignment", title: "MOVNTQ raises #GP for an operand that is not 8-byte aligned", verdict: "v64", severity: "medium",
		sdm: "MOVNTQ: Table 23-8, no alignment check but #AC",
		source: "src/rust/x64/vector.rs, moves, 0x0FE7", patch: "0002-mmx-sse.patch", group: "sse-move",
		claims: (d) => {
			if (d.name !== "movntq" || (decode(d.bytes, d.input, d.address).ea & 7n) === 0n) return null;
			// a #GP(0) at the instruction, which has no effect
			const fault = d.actual.error === 0 && d.actual.rip === BigInt(d.address) && d.actual.cr2 === 0n;
			return { vector: (actual) => actual === "13" && fault, "rflags.RF": bit_set, ...unchanged(d.input) };
		},
	},
	{
		id: "emms-top", title: "EMMS leaves TOP; the processor sets it to 0", verdict: "hardware", severity: "low",
		sdm: "EMMS: x87FPUTagWord := FFFFH; TOP is not mentioned",
		source: "src/rust/x64/vector.rs, moves, 0x0F77", patch: "0002-mmx-sse.patch", group: "mmx",
		claims: (d) => (d.name === "emms" ? unchanged(d.input, { memory: false, x87: true }) : null),
	},
	{
		id: "dp-unmasked-order", title: "DPPS with an unmasked exception leaves other MXCSR flags: the processor stops after the multiplications and handles both 128-bit lanes at once", verdict: "hardware", severity: "low",
		sdm: "DPPS: the pseudo-code checks for unmasked exceptions only after the first addition, as v64 does",
		source: "src/rust/cpu/simd_fp.rs, dot_product", group: "avx-float",
		claims: (d) => (/dpp[sd]/.test(d.name) && d.expected.vector === 19 && d.actual.vector === 19 ? Object.fromEntries(["IE", "DE", "OE", "UE", "PE"].map((flag) => ["mxcsr." + flag, any_bit])) : null),
	},
	{
		id: "sse-unmasked-precision", title: "with underflow or overflow unmasked, PE is set for the denormal or infinite form of a result that is exact with an unbounded exponent", verdict: "v64", severity: "low",
		sdm: "vol. 1, 4.9.1.5 and 4.9.1.6; IEEE 754 trapped results",
		source: "src/rust/cpu/simd_fp.rs, Fp::lane", group: "fma",
		claims: (d) => (d.expected.vector === 19 && d.actual.vector === 19 && (d.input.mxcsr & 0xc00) !== 0xc00 ? { "mxcsr.PE": bit_set } : null),
	},
	{
		id: "maskmov-cr2", title: "a faulting VMASKMOV or VPMASKMOV store reports an address of the page in CR2 that no selected element touches", verdict: "v64", severity: "low",
		sdm: "vol. 3, 4.7: CR2 holds the linear address that generated the exception",
		source: "src/rust/x64/vector.rs, masked stores", group: "avx-shuffle",
		claims: (d) => { const cr2 = /maskmov/.test(d.name) && d.expected.vector === 14 && masked_store_cr2(d); return cr2 ? { cr2 } : null; },
	},
	// ---- x87 ----
	{
		id: "x87-unmasked-result", title: "an unmasked #P, #O or #U discards the result: registers, TOP and memory stay as they were", verdict: "v64", severity: "medium",
		sdm: "vol. 1, 8.5.4 to 8.5.6: the result (scaled for #O and #U to a register) is stored, then the handler is invoked",
		source: "src/rust/x64/vector.rs, x87 (\"if x87_pending()\" restores the old registers)", group: "x87-arithmetic",
		claims: (d) => {
			const pending = d.expected.fsw & ~d.input.fcw & 0x38;
			if (!X87.test(d.name) || !pending || d.expected.vector !== 16) return null;
			// (#O and #U: PE is that of the infinite or denormal form, as in SSE)
			return { ...unchanged(d.input), ...(pending & 0x18 ? { "fsw.PE": any_bit } : {}) };
		},
	},
	{
		id: "x87-exact-underflow", title: "with #U unmasked, a result that is tiny but exact does not raise it", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.5: unmasked, #U is raised when the result is tiny, exact or not",
		source: "src/rust/x64/vector.rs, x87_exception_flags (SoftFloat reports underflow only with inexact)", group: "x87-arithmetic",
		repro: { name: "fmul st, st(i)", bytes: "d8c99b", input: { fcw: "36f", ftw: "3", st0: "18000000000000000", st1: "3ffe8000000000000000" } },
		claims: (d) => {
			if (!X87.test(d.name) || d.expected.vector !== 16 || d.actual.vector !== -1 || (d.expected.fsw & ~d.input.fcw & 0x3f) !== 16) return null;
			// the processor's result is scaled by 2^24576; v64's is the denormal itself
			return { ...NOT_DELIVERED, "fsw.UE": bit_clear, [destination(d)]: (actual, expected) => {
				const { s, e, m } = F.f80(expected), shift = BigInt(Math.max(0, 0x6001 - e));
				return m & ((1n << shift) - 1n) ? false : actual === F.hex80({ s, e: Math.max(0, e - 0x6000), m: m >> shift });
			} };
		},
	},
	{
		id: "x87-unsupported", fixed_only: true, repro: { name: "fadd st, st(i)", bytes: "d8c19b", input: { ftw: "3", st0: "40004000000000000000", st1: "3fff8000000000000000" } }, title: "unnormals, pseudo-infinities and pseudo-NaNs are computed with instead of raising #IA", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.2.2, Table 8-3: unsupported encodings generate an invalid-operation exception",
		source: "src/rust/softfloat.rs (SoftFloat does not check them)", group: "x87-arithmetic",
		claims: as_recorded("x87-unsupported"),
	},
	{
		id: "x87-c1", title: "C1 is not updated by most instructions (rounded up, or 0)", verdict: "v64", severity: "low",
		sdm: "FPU Flags Affected of each instruction: C1 set if rounded up, else cleared",
		source: "src/rust/cpu/fpu.rs", group: "x87-arithmetic",
		claims: (d) => (X87.test(d.name) ? { "fsw.C1": any_bit } : null),
	},
	{
		id: "x87-denormal", title: "the denormal-operand exception (DE) is never recorded", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.2",
		source: "src/rust/cpu/fpu.rs, FPU_EX_D unused; so an unmasked one is not delivered", group: "x87-arithmetic",
		claims: (d) => (X87.test(d.name) ? { "fsw.DE": bit_clear } : null),
	},
	{
		id: "x87-indefinite", title: "the default NaN is positive", verdict: "v64", severity: "low",
		sdm: "vol. 1, Table 4-3: the QNaN floating-point indefinite has sign 1",
		source: "src/rust/softfloat.rs, F80::INDEFINITE_NAN", patch: "0003-x87.patch", group: "x87-arithmetic",
		claims: (d) => {
			if (!X87.test(d.name)) return null;
			const claims = Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((i) => ["st" + i, (actual, expected) => expected === F.hex80(F.DEFAULT) && actual === F.hex80(F.STACK_NAN)]));
			const size = /^fstp? m/.test(d.name) ? x87_bytes(d.name) : 0;
			if (!size) return claims;
			const { ea } = decode(d.bytes, d.input, d.address), stored = load(d.expected, ea, size);
			if (stored === null || stored !== value({ 4: "ffc00000", 8: "fff8000000000000", 10: "ffffc000000000000000" }[size])) return claims;
			const sign = low_address(ea) + size - 1, field = sign - sign % 8;
			claims[`[${field.toString(16)}]`] = (actual, expected) => (value(actual) ^ value(expected)) === 0x80n << BigInt((sign - field) * 8);
			return claims;
		},
	},
	{
		id: "x87-underflow-nan", title: "an operation with an empty register and a NaN returns the NaN instead of the indefinite", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.1.1: the masked response to stack underflow is the floating-point indefinite",
		source: "src/rust/cpu/fpu.rs, fpu_get_sti (the operation still runs)", group: "x87-arithmetic",
		claims: (d) => {
			if (!X87.test(d.name) || !(d.expected.fsw & 0x40)) return null;
			const chosen = some_nan(d);
			return { [destination(d)]: (actual, expected) => expected === F.hex80(F.DEFAULT) && chosen(actual) };
		},
	},
	{
		id: "x87-snan-qnan", title: "the wrong NaN is returned when an operand is an SNaN: a memory SNaN is quieted before the NaN rules apply", verdict: "v64", severity: "low",
		sdm: "vol. 1, Table 4-7: of two SNaNs the larger significand, of an SNaN and a QNaN the QNaN",
		source: "src/rust/x64/vector.rs, x87_memory (F80::of_f32 and of_f64 before the operation)", group: "x87-arithmetic",
		claims: (d) => {
			if (!X87.test(d.name)) return null;
			const chosen = some_nan(d);
			return { [destination(d)]: (actual, expected) => F.is_nan(F.f80(expected)) && chosen(actual) };
		},
	},
	{
		id: "x87-empty-destination", title: "a result written to an empty register does not mark it valid", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.1.7: writing a register updates its tag",
		source: "src/rust/cpu/fpu.rs, fpu_write_st", patch: "0003-x87.patch", group: "x87-arithmetic",
		claims: (d) => {
			if (!X87.test(d.name)) return null;
			// the registers written, all empty before, stay marked empty
			return { ftw: (actual, expected) => { const [a, e] = [parseInt(actual, 16), parseInt(expected, 16)]; return (a & ~e) === 0 && (e & ~a & d.input.ftw) === 0; } };
		},
	},
	{
		id: "x87-constants", title: "FLDPI, FLDL2T, FLDL2E, FLDLG2 and FLDLN2 load double-precision constants", verdict: "v64", severity: "medium",
		sdm: "FLDPI etc.: a 66-bit constant rounded by RC to double extended precision, without #P",
		source: "src/rust/cpu/instructions.rs, instr16_D9_5_reg", patch: "0003-x87.patch", group: "x87-other",
		claims: (d) => (/^fld(pi|l2t|l2e|lg2|ln2)$/.test(d.name) ? constant(d) : null),
	},
	{
		id: "x87-fprem", title: "FPREM and FPREM1 divide, round and subtract: wrong remainders, quotient bits and flags unless the quotient is small", verdict: "v64", severity: "medium",
		sdm: "FPREM: the remainder is exact; C2 = 1 while the exponent difference is 64 or more",
		source: "src/rust/cpu/fpu.rs, fpu_fprem", patch: "0003-x87.patch", group: "x87-other",
		// 1e22 mod 3: the processor reduces in part (C2); v64 says 0, complete
		repro: { name: "fprem", bytes: "d9f89b", input: { ftw: "3", st0: "4048878678326eac9000", st1: "4000c000000000000000" }, mask: {} },
		claims: (d) => (/^fprem1?$/.test(d.name) ? fprem(d) : null),
	},
	{
		id: "x87-fxtract", title: "FXTRACT loses the significand's sign, does not normalize denormals and mishandles infinities and NaNs", verdict: "v64", severity: "low",
		sdm: "FXTRACT: the significand has the sign and magnitude of the original",
		source: "src/rust/cpu/fpu.rs, fpu_fxtract", patch: "0003-x87.patch", group: "x87-other",
		claims: (d) => (d.name === "fxtract" ? fxtract(d) : null),
	},
	{
		id: "x87-fscale", title: "FSCALE multiplies by a double-precision power of two: rounds to the precision control and loses results and flags at the ends of the range", verdict: "v64", severity: "low",
		sdm: "FSCALE: adds the truncated ST(1) to the exponent of ST(0); precision control does not apply (vol. 1, 8.1.5.2)",
		source: "src/rust/softfloat.rs, F80::scale", group: "x87-other",
		claims: (d) => (d.name === "fscale" ? fscale(d) : null),
	},
	{
		id: "x87-ftst-invalid", title: "FTST of a NaN does not raise #IA", verdict: "v64", severity: "low",
		sdm: "FTST: #IA for a NaN of either kind",
		source: "src/rust/cpu/fpu.rs, fpu_ftst", patch: "0003-x87.patch", group: "x87-other",
		claims: (d) => (d.name === "ftst" && (d.expected.fsw & 1) && F.is_nan(operand(d.input, 0)) ? { "fsw.IE": bit_clear, ...(d.input.fcw & 1 ? {} : NOT_DELIVERED) } : null),
	},
	{
		id: "x87-fist16-precision", title: "FIST, FISTP and FISTTP m16 raise #P as well as #IA for a value outside 16 bits", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.6 and 8.7: no post-computation exception once #IA is detected",
		source: "src/rust/x64/vector.rs, x87_memory (width == 16)", patch: "0003-x87.patch", group: "x87-transfer",
		claims: (d) => {
			if (!/^fistt?p? m16$/.test(d.name) || (d.expected.fsw & 0x21) !== 1) return null;
			// (masked, the invalid result is stored)
			if (d.input.fcw & 1 && load(d.expected, decode(d.bytes, d.input, d.address).ea, 2) !== 0x8000n) return null;
			return { "fsw.PE": bit_set, ...(d.input.fcw & 0x20 ? {} : { ...DELIVERED, ...unchanged(d.input) }) };
		},
	},
	{
		id: "x87-fbstp-negative-zero", title: "FBSTP of a negative value that rounds to 0 stores +0; the processor stores -0", verdict: "hardware", severity: "low",
		sdm: "FBSTP, -1 < F < -0: \"±0 or ±1, depending on the rounding mode\"",
		source: "src/rust/x64/vector.rs, x87_memory (sign of the integer)", patch: "0003-x87.patch", group: "x87-transfer",
		claims: (d) => {
			if (d.name !== "fbstp") return null;
			const { ea } = decode(d.bytes, d.input, d.address);
			if (load(d.expected, ea, 10) !== 0x80n << 72n) return null;
			const sign = low_address(ea) + 9, field = sign - sign % 8;
			return { [`[${field.toString(16)}]`]: (actual, expected) => value(expected) - value(actual) === 0x80n << BigInt((sign - field) * 8) };
		},
	},
	{
		id: "x87-pseudo-denormal", fixed_only: true, title: "arithmetic on pseudo-denormals (exponent 0 with the integer bit set) treats them as half their value", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.2.2: a pseudo-denormal is a valid operand, \"handled correctly when encountered as source operands\"",
		source: "SoftFloat's extF80 add, subtract", group: "x87-arithmetic",
		repro: { name: "fadd st, st(i)", bytes: "d8c09b", input: { ftw: "1", st0: "aa82341c6984edfb" } },
		claims: as_recorded("x87-pseudo-denormal"),
	},
	{
		id: "x87-f2xm1-cancellation", title: "F2XM1 computes 2^x and subtracts 1, FYL2XP1 adds 1 and takes the logarithm: a small argument loses all but a few bits", verdict: "v64", severity: "medium",
		sdm: "F2XM1, FYL2XP1: exist for \"optimal accuracy\" for values close to 0",
		source: "src/rust/cpu/fpu.rs, fpu_f2xm1 and fpu_fyl2xp1", patch: "0003-x87.patch", group: "x87-transcendental",
		// log2(1 + 1e-15): 11% off
		repro: { name: "fyl2xp1", bytes: "d9f99b", input: { ftw: "3", st0: "3fcd901d7cf73ab0b000", st1: "3fff8000000000000000" }, mask: { fsw: 0x4700 } },
		claims: (d) => {
			// further off than the others ever are
			const claims = /^(f2xm1|fyl2xp1)$/.test(d.name) && transcendental(d);
			return claims ? { st0: (actual, expected) => !close(F.f80(actual), F.f80(expected)) && claims.st0(actual) } : null;
		},

	},
	{
		id: "x87-transcendental-f64", title: "FSIN, FCOS, FSINCOS, FPTAN, FPATAN, FYL2X, FYL2XP1 and F2XM1 are computed in double precision (documented by upstream)", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.3.10: less than 1 ulp of error in double extended precision",
		source: "src/rust/softfloat.rs, F80::sin, ln, two_pow, ...", group: "x87-transcendental",
		claims: (d) => transcendental(d),
	},
	{
		id: "x87-frndint-precision", title: "FRNDINT does not raise #P", verdict: "v64", severity: "low",
		sdm: "FRNDINT: #P if the source is not an integral value",
		source: "src/rust/softfloat.rs, F80::round (raise_inexact false)", patch: "0003-x87.patch", group: "x87-other",
		claims: (d) => (d.name === "frndint" ? { "fsw.PE": bit_clear, ...(d.input.fcw & 0x20 ? {} : NOT_DELIVERED) } : null),
	},
];

// check-variants.mjs tests a build with the proposed patches: what they fix
// is no longer expected
const ACTIVE = process.env.X86_DIFF_PROPOSED ? KNOWN.filter((k) => !k.patch) : KNOWN;

/**
 * The entries that together explain a divergence, or null. `d`: id, name,
 * bytes, address, input, expected and actual (records), fields.
 */
export function explain(d) {
	const used = new Set(), claims = new Map();
	for (const { field, expected, actual } of d.fields) {
		const entry = ACTIVE.find((k) => {
			if (!claims.has(k)) claims.set(k, k.claims(d) || {});
			return claims.get(k)[field]?.(actual, expected);
		});
		if (!entry) return null;
		used.add(entry.id);
	}
	return [...used];
}
