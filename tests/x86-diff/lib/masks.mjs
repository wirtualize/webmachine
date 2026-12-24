// What the comparison leaves out, and why. Every reason is one the Intel SDM
// gives; "a difference was seen" is not one. A mask is
//     { flags, regs: [n], reasons: [name], approx }
// on a slot, and may depend on the input (a shift count), so a test gives a
// function of the input record. Fields a mask hides are still counted when
// they differ (the "undefined" census), because software sometimes relies on
// what hardware does there.
import { FLAG } from "./layout.mjs";

const { CF, PF, AF, ZF, SF, OF } = FLAG;

export const REASONS = {
	"logic-af": "AND, OR, XOR, TEST: \"the state of the AF flag is undefined\" (SDM vol. 2, Flags Affected)",
	"shift-af": "SHL, SHR, SAR with a non-zero count: AF is undefined",
	"shift-of": "shifts and double shifts by more than 1: OF is undefined (defined \"only for 1-bit shifts\")",
	"shift-cf": "SHL and SHR: CF is undefined where the count is greater than or equal to the operand size",
	"rotate-of": "rotates by more than 1: OF is undefined (defined \"only for the 1-bit rotates\")",
	"dshift-af": "SHLD, SHRD with a non-zero count: AF is undefined",
	"dshift-size": "SHLD, SHRD with a count greater than the operand size: the destination, CF, OF, SF, ZF, AF and PF are undefined",
	"mul-flags": "MUL, IMUL: SF, ZF, AF and PF are undefined",
	"div-flags": "DIV, IDIV: CF, OF, SF, ZF, AF and PF are undefined",
	"bt-flags": "BT, BTS, BTR, BTC: OF, SF, AF and PF are undefined (ZF is unaffected)",
	"bsf-flags": "BSF, BSR: CF, OF, SF, AF and PF are undefined",
	"bsf-zero": "BSF, BSR with a zero source: the destination is undefined",
	"tzcnt-flags": "TZCNT, LZCNT: OF, SF, PF and AF are undefined",
	"bmi-af-pf": "ANDN, BLSI, BLSR, BLSMSK, BZHI: AF and PF are undefined",
	"bextr-flags": "BEXTR: AF, SF and PF are undefined",
	"x87-cc": "x87 instructions whose Flags Affected list C0, C2 and C3 as undefined",
	"x87-cc-all": "FFREE, FNOP, FLDCW: C0, C1, C2 and C3 are undefined",
	"x87-approx": "transcendental x87 results are specified to within 1 ulp, not exactly (SDM vol. 1, 8.3.10); C1 follows the rounding of that result",
	"rcp-approx": "RCPPS, RCPSS, RSQRTPS, RSQRTSS: specified by a relative error of at most 1.5 * 2^-12, not exactly",
	"dp-nan": "DPPS, DPPD: \"horizontal propagation of NaNs to the destination and the positioning of those NaNs in the destination is implementation dependent\" (which NaN; that it is one is compared)",
	"gather-fault": "a faulting gather: elements after the faulting one \"may or may not be completed\", and the upper halves of destination and mask may be zeroed already",
	"mmx-fault": "an MMX instruction that faults: the host has already set TOP to 0 (and for conversions the tags to valid) when it delivers the fault. The SDM does not describe this; v64 leaves the x87 state alone, as for any restartable fault",
	"m80-partial": "FSTP m80 and FBSTP that fault: an access of more than 8 bytes may complete in part (SDM vol. 3, 9.1.1), and the host's does",
	"fcomi-unmasked": "FCOMI, FUCOMI with #IA unmasked: EFLAGS \"are set only if the exception is masked\"; the host sets them all the same, v64 does not",
	"sequence": "a flag left undefined by an instruction of the sequence and not written after it",
};
export const GLOBAL_MASKS = {
	"FOP, FIP, FDP": "x87 last-instruction pointers: whether they are updated without an unmasked exception, and the selectors, depend on CPUID.7:EBX[6] and [13], which differ between the host and v64",
	"XSAVE header": "XSTATE_BV reports XINUSE, which an implementation may set for a component in its initial configuration (SDM vol. 1, 13.6)",
	"ST(i) bits 80-127": "reserved in the FXSAVE area",
	"MXCSR_MASK": "a constant of the processor, not of the instruction",
};

const mask = (flags, ...reasons) => ({ flags, regs: [], reasons });
export const NONE = mask(0);
export const LOGIC = mask(AF, "logic-af");
export const MUL = mask(SF | ZF | AF | PF, "mul-flags");
export const DIV = mask(CF | OF | SF | ZF | AF | PF, "div-flags");
export const BT = mask(OF | SF | AF | PF, "bt-flags");
export const TZCNT = mask(OF | SF | PF | AF, "tzcnt-flags");
export const BMI = mask(AF | PF, "bmi-af-pf");
export const BEXTR = mask(AF | SF | PF, "bextr-flags");

/** kind: rol ror rcl rcr shl shr sal sar (ModRM.reg order); count: the raw CL or imm8 */
export function shift(kind, bits, count) {
	const n = count & (bits === 64 ? 63 : 31);
	if (n === 0) return NONE;
	if (kind < 4) return n === 1 ? NONE : mask(OF, "rotate-of");
	const result = { flags: AF, regs: [], reasons: ["shift-af"] };
	if (n !== 1) { result.flags |= OF; result.reasons.push("shift-of"); }
	if (kind !== 7 && n >= bits) { result.flags |= CF; result.reasons.push("shift-cf"); }
	return result;
}
/** SHLD, SHRD; `target`: the destination register, or -1 for memory */
export function double_shift(bits, count, target) {
	const n = count & (bits === 64 ? 63 : 31);
	if (n === 0) return NONE;
	if (n > bits) return { flags: CF | OF | SF | ZF | AF | PF, regs: target < 0 ? [] : [target], memory: target < 0, reasons: ["dshift-size"] };
	return n === 1 ? mask(AF, "dshift-af") : mask(AF | OF, "dshift-af", "shift-of");
}
export function bit_scan(zero, target) {
	const flags = CF | OF | SF | AF | PF;
	return zero ? { flags, regs: [target], reasons: ["bsf-flags", "bsf-zero"] } : mask(flags, "bsf-flags");
}
export const FCOMI_UNMASKED = { flags: 0x8d5, regs: [], reasons: ["fcomi-unmasked"] };
/** Applied only where the reference delivered an exception */
export const MMX_FAULT = { x87_transition: true, reasons: ["mmx-fault"] };
export const PARTIAL_STORE = { memory: true, reasons: ["m80-partial"] };
export const gather_fault = (...registers) => ({ xmm: registers, reasons: ["gather-fault"] });
/** FSW condition codes to leave out */
export const X87_CC = { flags: 0, regs: [], fsw: 0x4500, reasons: ["x87-cc"] };
export const X87_CC_ALL = { flags: 0, regs: [], fsw: 0x4700, reasons: ["x87-cc-all"] };
