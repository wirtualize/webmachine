// Confirmed, triaged divergences of v64 bc033e2 from the reference: the
// expected failures of the gate. A divergence passes the gate only when every
// differing field is claimed by an entry whose name, input and direction
// match; anything else fails. An entry that no longer matches anything in the
// gate's fixed cases fails too, so a fix (or a pin update) has to remove it.
//
// verdict: "v64"       contradicts the Intel SDM
//          "hardware"  the SDM is silent; differs from the processor
// severity: what it can do to a guest. patch: the candidate fix.
import { Record } from "./lib/batch.mjs";

const MASKS = 0x3f;
const x87 = (name) => /^f/.test(name);
const unsupported = (m, e) => (e & 0x7fff) !== 0 && m >> 63n === 0n;
/** A register the input marks as filled holds an unnormal, pseudo-infinity or pseudo-NaN */
const has_unsupported = (input) => {
	const top = (input.fsw >> 11) & 7;
	for (let i = 0; i < 8; i++) {
		if (!((input.ftw >> ((top + i) & 7)) & 1)) continue;
		if (unsupported(input.view.getBigUint64(Record.st(i), true), input.view.getUint16(Record.st(i) + 8, true))) return true;
	}
	return false;
};
const st = (field) => /^st\d$/.test(field);
const memory = (field) => field.startsWith("[");
const value = (hex) => BigInt("0x" + hex);
/** Only the sign bit of default NaNs differs, in a register or stored by FST */
const nan_sign = (name, { field, expected, actual }) => {
	if (!st(field) && !(memory(field) && /^fstp? m/.test(name))) return false;
	const d = value(expected) ^ value(actual);
	if (st(field)) return expected === "ffffc000000000000000" && actual === "7fffc000000000000000";
	return memory(field) && (d & 0x8080808080808080n) === d;
};

const REGISTER = { rcx: 1, rsi: 6, rdi: 7 };
const TRANSCENDENTAL = /^(fsin|fcos|fsincos|fptan|fpatan|fyl2x|fyl2xp1|f2xm1)$/;
/** The distance of two 80-bit results in units of the last place */
const ulps = ({ expected, actual }) => {
	const linear = (hex) => { const v = value(hex); return ((v >> 64n & 0x7fffn) << 63n) | (v & 0x7fffffffffffffffn); };
	const d = linear(expected) - linear(actual);
	return d < 0n ? -d : d;
};

export const KNOWN = [
	// ---- integer ----
	{
		id: "shrd16-count-16", title: "SHRD r/m16 by 16 returns the wrong CF", verdict: "v64", severity: "low",
		sdm: "SHRD: CF := BIT[DEST, COUNT - 1]; only COUNT > SIZE is undefined",
		source: "src/rust/x64/execute.rs, wide::execute 0x0FAC/0x0FAD", patch: "0001-integer.patch", group: "shift",
		match: (d, f) => d.name.endsWith("shrd16") && f.field === "rflags.CF",
	},
	{
		id: "enter-nested-overlap", title: "ENTER with nesting reads the old frame pointers before its first push", verdict: "v64", severity: "low",
		sdm: "ENTER: Push(RBP) precedes the loop that reads [RBP - 8 * i]",
		source: "src/rust/x64/execute.rs, 0xC8", patch: "0001-integer.patch", group: "control",
		match: (d, f) => d.name === "enter/leave" && memory(f.field),
	},
	{
		id: "rep-a32-upper", title: "REP with a 67h prefix that completes no iteration (ECX = 0, or the first element faults): the processor clears bits 32-63 of RCX (for MOVS and STOS of the pointers too)", verdict: "hardware", severity: "low",
		sdm: "REP: the upper halves are not mentioned; with an iteration they are cleared, in v64 too",
		source: "src/rust/x64/execute.rs, string (returns before any register is written)", group: "strings",
		match: (d, f) => d.name.endsWith(" a32") && ["rcx", "rsi", "rdi"].includes(f.field) && (value(f.actual) === d.input.gpr(REGISTER[f.field])) && ((d.input.gpr(1) & 0xffffffffn) === 0n || d.expected.vector === 14) && (value(f.expected) & 0xffffffffn) === (value(f.actual) & 0xffffffffn),
	},
	{
		id: "rep-compare-fault-flags", title: "a faulting REPE/REPNE CMPS or SCAS leaves the last comparison's flags in the pushed RFLAGS", verdict: "v64", severity: "low",
		sdm: "REP: \"the EFLAGS value is restored to the state prior to the execution of the instruction\"",
		source: "src/rust/x64/execute.rs, string (each iteration commits RFLAGS)", group: "strings",
		match: (d, f) => /^rep(ne)? (cmps|scas)/.test(d.name) && d.expected.vector === 14 && f.field.startsWith("rflags."),
	},
	// ---- MMX and SSE ----
	{
		id: "movntq-alignment", title: "MOVNTQ raises #GP for an operand that is not 8-byte aligned", verdict: "v64", severity: "medium",
		sdm: "MOVNTQ: Table 23-8, no alignment check but #AC",
		source: "src/rust/x64/vector.rs, 0x0FE7", patch: "0002-mmx-sse.patch", group: "sse-move",
		match: (d) => d.name === "movntq" && d.actual.vector === 13 && d.expected.vector !== 13,
	},
	{
		id: "emms-top", title: "EMMS leaves TOP; the processor sets it to 0", verdict: "hardware", severity: "low",
		sdm: "EMMS: x87FPUTagWord := FFFFH; TOP is not mentioned",
		source: "src/rust/x64/vector.rs, 0x0F77", patch: "0002-mmx-sse.patch", group: "mmx",
		match: (d, f) => d.name === "emms" && (f.field === "fsw.TOP" || st(f.field)),
	},
	{
		id: "dp-unmasked-order", title: "DPPS with an unmasked exception leaves other MXCSR flags: the processor stops after the multiplications and handles both 128-bit lanes at once", verdict: "hardware", severity: "low",
		sdm: "DPPS: the pseudo-code checks for unmasked exceptions only after the first addition, as v64 does",
		source: "src/rust/cpu/simd_fp.rs, dot_product", group: "avx-float",
		match: (d, f) => /dpp[sd]/.test(d.name) && f.field.startsWith("mxcsr.") && d.expected.vector === 19 && d.actual.vector === 19,
	},
	{
		id: "sse-unmasked-precision", title: "with underflow or overflow unmasked, PE is set for the denormal or infinite form of a result that is exact with an unbounded exponent", verdict: "v64", severity: "low",
		sdm: "vol. 1, 4.9.1.5 and 4.9.1.6; IEEE 754 trapped results",
		source: "src/rust/cpu/simd_fp.rs, Fp::lane", group: "fma",
		match: (d, f) => f.field === "mxcsr.PE" && f.expected === "0" && d.expected.vector === 19 && (d.input.mxcsr & 0xc00) !== 0xc00,
	},
	{
		id: "maskmov-cr2", title: "a faulting VMASKMOV or VPMASKMOV store reports an address of the page in CR2 that no selected element touches", verdict: "v64", severity: "low",
		sdm: "vol. 3, 4.7: CR2 holds the linear address that generated the exception",
		source: "src/rust/x64/vector.rs, masked stores", group: "avx-shuffle",
		match: (d, f) => /maskmov/.test(d.name) && f.field === "cr2" && value(f.expected) >> 12n === value(f.actual) >> 12n,
	},
	// ---- x87 ----
	{
		id: "x87-unmasked-result", title: "an unmasked #P, #O or #U discards the result: registers, TOP and memory stay as they were", verdict: "v64", severity: "medium",
		sdm: "vol. 1, 8.5.4 to 8.5.6: the result (scaled for #O and #U to a register) is stored, then the handler is invoked",
		source: "src/rust/x64/vector.rs, x87 (\"if x87_pending()\" restores the old registers)", group: "x87-arithmetic",
		match: (d) => x87(d.name) && (d.expected.fsw & ~d.input.fcw & 0x38) !== 0,
	},
	{
		id: "x87-unsupported", title: "unnormals, pseudo-infinities and pseudo-NaNs are computed with instead of raising #IA", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.2.2, Table 8-3: unsupported encodings generate an invalid-operation exception",
		source: "src/rust/softfloat.rs (SoftFloat does not check them)", group: "x87-arithmetic",
		match: (d) => x87(d.name) && has_unsupported(d.input) && (d.expected.fsw & 1) === 1,
	},
	{
		id: "x87-c1", title: "C1 is not updated by most instructions (rounded up, or 0)", verdict: "v64", severity: "low",
		sdm: "FPU Flags Affected of each instruction: C1 set if rounded up, else cleared",
		source: "src/rust/cpu/fpu.rs", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && f.field === "fsw.C1",
	},
	{
		id: "x87-denormal", title: "the denormal-operand exception (DE) is never recorded", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.2",
		source: "src/rust/cpu/fpu.rs, FPU_EX_D unused; so an unmasked one is not delivered", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && (f.field === "fsw.DE" && f.actual === "0" || (d.expected.fsw & ~d.input.fcw & 2) !== 0),
	},
	{
		id: "x87-indefinite", title: "the default NaN is positive", verdict: "v64", severity: "low",
		sdm: "vol. 1, Table 4-3: the QNaN floating-point indefinite has sign 1",
		source: "src/rust/softfloat.rs, F80::INDEFINITE_NAN", patch: "0003-x87.patch", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && nan_sign(d.name, f),
	},
	{
		id: "x87-underflow-nan", title: "an operation with an empty register and a NaN returns the NaN instead of the indefinite", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.1.1: the masked response to stack underflow is the floating-point indefinite",
		source: "src/rust/cpu/fpu.rs, fpu_get_sti (the operation still runs)", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && st(f.field) && f.expected === "ffffc000000000000000" && (d.expected.fsw & 0x40) !== 0 && /^[7f]fff[89a-f]/.test(f.actual),
	},
	{
		id: "x87-snan-qnan", title: "the wrong NaN is returned when an operand is an SNaN: a memory SNaN is quieted before the NaN rules apply", verdict: "v64", severity: "low",
		sdm: "vol. 1, Table 4-7: of two SNaNs the larger significand, of an SNaN and a QNaN the QNaN",
		source: "src/rust/x64/vector.rs, x87_memory (F80::of_f32 and of_f64 before the operation)", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && st(f.field) && /^[7f]fff[c-f]/.test(f.expected) && /^[7f]fff[c-f]/.test(f.actual) && f.expected !== "ffffc000000000000000",
	},
	{
		id: "x87-empty-destination", title: "a result written to an empty register does not mark it valid", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.1.7: writing a register updates its tag",
		source: "src/rust/cpu/fpu.rs, fpu_write_st", patch: "0003-x87.patch", group: "x87-arithmetic",
		match: (d, f) => x87(d.name) && f.field === "ftw" && (parseInt(f.expected, 16) & parseInt(f.actual, 16)) === parseInt(f.actual, 16),
	},
	{
		id: "x87-constants", title: "FLDPI, FLDL2T, FLDL2E, FLDLG2 and FLDLN2 load double-precision constants", verdict: "v64", severity: "medium",
		sdm: "FLDPI etc.: a 66-bit constant rounded by RC to double extended precision, without #P",
		source: "src/rust/cpu/instructions.rs, instr_D9_5_reg", patch: "0003-x87.patch", group: "x87-other",
		match: (d, f) => /^fld(pi|l2t|l2e|lg2|ln2)$/.test(d.name) && (["st0", "fsw.PE"].includes(f.field) || !(d.input.fcw & 0x20)),
	},
	{
		id: "x87-fprem", title: "FPREM and FPREM1 divide, round and subtract: wrong remainders, quotient bits and flags unless the quotient is small", verdict: "v64", severity: "medium",
		sdm: "FPREM: the remainder is exact; C2 = 1 while the exponent difference is 64 or more",
		source: "src/rust/cpu/fpu.rs, fpu_fprem", patch: "0003-x87.patch", group: "x87-other",
		match: (d, f) => /^fprem1?$/.test(d.name) && (st(f.field) || f.field.startsWith("fsw.") || (d.input.fcw & MASKS) !== MASKS),
	},
	{
		id: "x87-fxtract", title: "FXTRACT loses the significand's sign, does not normalize denormals and mishandles infinities and NaNs", verdict: "v64", severity: "low",
		sdm: "FXTRACT: the significand has the sign and magnitude of the original",
		source: "src/rust/cpu/fpu.rs, fpu_fxtract", patch: "0003-x87.patch", group: "x87-other",
		match: (d, f) => d.name === "fxtract" && (st(f.field) || f.field === "ftw" || f.field.startsWith("fsw.")),
	},
	{
		id: "x87-fscale", title: "FSCALE multiplies by a double-precision power of two: rounds to the precision control and loses results and flags at the ends of the range", verdict: "v64", severity: "low",
		sdm: "FSCALE: adds the truncated ST(1) to the exponent of ST(0); precision control does not apply (vol. 1, 8.1.5.2)",
		source: "src/rust/softfloat.rs, F80::scale", group: "x87-other",
		match: (d, f) => d.name === "fscale" && (f.field === "st0" || f.field.startsWith("fsw.") || (d.input.fcw & MASKS) !== MASKS),
	},
	{
		id: "x87-ftst-invalid", title: "FTST of a NaN does not raise #IA", verdict: "v64", severity: "low",
		sdm: "FTST: #IA for a NaN of either kind",
		source: "src/rust/cpu/fpu.rs, fpu_ftst", patch: "0003-x87.patch", group: "x87-other",
		// (unmasked, it is then not delivered either)
		match: (d, f) => d.name === "ftst" && (d.expected.fsw & 1) === 1 && (f.field === "fsw.IE" && f.actual === "0" || !(d.input.fcw & 1)),
	},
	{
		id: "x87-fist16-precision", title: "FIST, FISTP and FISTTP m16 raise #P as well as #IA for a value outside 16 bits", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.5.6 and 8.7: no post-computation exception once #IA is detected",
		source: "src/rust/x64/vector.rs, x87_memory (width == 16)", patch: "0003-x87.patch", group: "x87-transfer",
		// (unmasked, the #P is delivered and the store suppressed)
		match: (d, f) => /^fistt?p? m16$/.test(d.name) && (d.expected.fsw & 0x21) === 1 && (f.field === "fsw.PE" || !(d.input.fcw & 0x20)),
	},
	{
		id: "x87-fbstp-negative-zero", title: "FBSTP of a negative value that rounds to 0 stores +0; the processor stores -0", verdict: "hardware", severity: "low",
		sdm: "FBSTP, -1 < F < -0: \"±0 or ±1, depending on the rounding mode\"",
		source: "src/rust/x64/vector.rs, x87_memory (sign of the integer)", patch: "0003-x87.patch", group: "x87-transfer",
		match: (d, f) => d.name === "fbstp" && memory(f.field) && value(f.actual) < value(f.expected) && ((v) => (v & (v - 1n)) === 0n && (v & 0x8080808080808080n) !== 0n)(value(f.expected) ^ value(f.actual)),
	},
	{
		id: "x87-pseudo-denormal", title: "arithmetic on pseudo-denormals (exponent 0 with the integer bit set) treats them as half their value", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.2.2: a pseudo-denormal is a valid operand, \"handled correctly when encountered as source operands\"",
		source: "SoftFloat's extF80 add, subtract", group: "x87-arithmetic",
		repro: { name: "fadd st, st(i)", bytes: "d8c09b", input: { ftw: "1", st0: "aa82341c6984edfb" } },
		match: (d, f) => /^f(add|sub)/.test(d.name) && (st(f.field) || ["fsw.UE", "fsw.PE"].includes(f.field)) && [0, 1, 2, 3, 4, 5, 6, 7].some((i) => (d.input.view.getUint16(Record.st(i) + 8, true) & 0x7fff) === 0 && d.input.view.getBigUint64(Record.st(i), true) >> 63n === 1n),
	},
	{
		id: "x87-transcendental-f64", title: "FSIN, FCOS, FSINCOS, FPTAN, FPATAN, FYL2X, FYL2XP1 and F2XM1 are computed in double precision (documented by upstream)", verdict: "v64", severity: "low",
		sdm: "vol. 1, 8.3.10: less than 1 ulp of error in double extended precision",
		source: "src/rust/softfloat.rs, F80::sin, ln, two_pow, ...", group: "x87-transcendental",
		// (FYL2X of a value close to 1 also loses what rounding that value drops)
		match: (d, f) => TRANSCENDENTAL.test(d.name) && (f.field === "fsw.PE" || st(f.field) && ulps(f) <= 1n << (d.name === "fyl2x" ? 32n : 15n)),
	},
	{
		id: "x87-f2xm1-cancellation", title: "F2XM1 computes 2^x and subtracts 1, FYL2XP1 adds 1 and takes the logarithm: a small argument loses all but a few bits", verdict: "v64", severity: "medium",
		sdm: "F2XM1, FYL2XP1: exist for \"optimal accuracy\" for values close to 0",
		source: "src/rust/cpu/fpu.rs, fpu_f2xm1 and fpu_fyl2xp1", patch: "0003-x87.patch", group: "x87-transcendental",
		match: (d, f) => /^(f2xm1|fyl2xp1)$/.test(d.name) && st(f.field) && ulps(f) > 1n << 15n,
	},
	{
		id: "x87-frndint-precision", title: "FRNDINT does not raise #P", verdict: "v64", severity: "low",
		sdm: "FRNDINT: #P if the source is not an integral value",
		source: "src/rust/softfloat.rs, F80::round (raise_inexact false)", patch: "0003-x87.patch", group: "x87-other",
		match: (d, f) => d.name === "frndint" && f.field === "fsw.PE" && f.actual === "0",
	},
];

// check-variants.mjs tests a build with the proposed patches: what they fix
// is no longer expected
const ACTIVE = process.env.X86_DIFF_PROPOSED ? KNOWN.filter((k) => !k.patch) : KNOWN;

/**
 * The entries that together explain a divergence, or null. `d` has name,
 * input, expected and actual (records) and fields.
 */
export function explain(d) {
	const used = new Set();
	for (const field of d.fields) {
		const entry = ACTIVE.find((k) => k.match(d, field));
		if (!entry) return null;
		used.add(entry.id);
	}
	return [...used];
}
