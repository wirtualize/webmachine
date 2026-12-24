// x87: arithmetic at every precision and rounding mode, loads and stores of
// every format, comparisons, stack faults, BCD, and the control instructions.
// Each test ends with FWAIT, so an unmasked exception is delivered as #MF
// inside the tested bytes.
import * as M from "../masks.mjs";
import { float80, float32, float64, integer, poke } from "../values.mjs";
import { Record } from "../batch.mjs";
import { modrm_test, plain } from "./integer.mjs";

const WAIT = [0x9b];

/**
 * Operands v64 computes with predictably: not the unsupported encodings, nor
 * pseudo-denormals (both have a recorded case, see known-divergences.mjs)
 */
function operand80(rng) {
	for (;;) {
		const [m, e] = float80(rng), integer_bit = m >> 63n === 1n, exponent = e & 0x7fff;
		if (exponent === 0 ? !integer_bit : integer_bit) return [m, e];
	}
}
/** Instructions that only move or classify the bits take every encoding */
const RAW = { values: float80 };

/** `masked`: no exception is unmasked */
export function x87_state(record, inputs, { depth, values = operand80, masked = false } = {}) {
	const top = inputs.below(8);
	const filled = depth ?? (inputs.chance(0.85) ? inputs.int(2, 7) : inputs.below(9));
	let tags = 0;
	for (let i = 0; i < filled; i++) tags |= 1 << ((top + i) & 7);
	record.ftw = tags;
	let control = 0x37f;
	if (inputs.chance(0.6)) control = 0x7f | (inputs.pick([0, 2, 3, 3]) << 8) | (inputs.below(4) << 10) | (inputs.below(2) << 6);
	// (never #D: v64 does not detect it, so nothing after it could be compared)
	if (!masked && inputs.chance(0.12)) control &= ~(1 << inputs.pick([0, 2, 3, 4, 5]));
	record.fcw = control;
	// sticky exceptions only where they are masked: none is pending
	record.fsw = (top << 11) | (inputs.u32() & 0x4700) | (inputs.chance(0.2) ? inputs.u32() & control & 0x3f : 0);
	for (let i = 0; i < 8; i++) {
		const [m, e] = values(inputs);
		record.view.setBigUint64(Record.st(i), m, true);
		record.view.setUint16(Record.st(i) + 8, e, true);
	}
	// operands that cancel or compare equal
	if (inputs.chance(0.15)) {
		const from = Record.st(inputs.below(4)), to = Record.st(inputs.below(4));
		record.view.setBigUint64(to, record.view.getBigUint64(from, true) ^ BigInt(inputs.below(2)), true);
		record.view.setUint16(to + 8, record.view.getUint16(from + 8, true) ^ (inputs.below(2) << 15), true);
	}
}
/** An operand of the instruction's memory format */
function store_operand(record, inputs, address, format) {
	if (address === undefined || address >= 0x800000000000) return;
	switch (format) {
		case "m32": return poke(record, address, BigInt(float32(inputs)), 4);
		case "m64": return poke(record, address, float64(inputs), 8);
		case "m80": { const [m, e] = float80(inputs); poke(record, address, m, 8); return poke(record, address + 8, BigInt(e), 2); }
		case "bcd": for (let i = 0; i < 10; i++) poke(record, address + i, BigInt(i === 9 ? inputs.pick([0, 0x80]) : inputs.below(10) * 16 + inputs.below(10)), 1); return;
		case "cw": return poke(record, address, BigInt(0x40 | (inputs.below(4) << 10) | (inputs.pick([0, 2, 3]) << 8) | (inputs.chance(0.8) ? 0x3f : inputs.below(64))), 2);
		default: return poke(record, address, integer(inputs), 8);
	}
}
const memory = (rng, at, name, bits, op, digit, format, mask = M.X87_CC, options) => {
	const test = modrm_test(rng, at, name, bits, { op, reg: digit }, {
		need_memory: true, mask: bits === 80 ? { ...mask, on_fault: M.PARTIAL_STORE } : mask,
		setup(record, inputs, address) {
			x87_state(record, inputs, options);
			// a memory fault and an unmasked x87 exception at once have no defined order
			if (Record.window(address) < 0 || Record.window(address + bits / 8 - 1) < 0) record.fcw |= 0x3f;
			store_operand(record, inputs, address, format);
		},
	});
	return { ...test, bytes: [...test.bytes, ...WAIT] };
};
const registers = (name, bytes, mask = M.X87_CC, options) => plain(name, [...bytes, ...WAIT], mask, (record, inputs) => x87_state(record, inputs, options));

const ARITHMETIC = ["fadd", "fmul", "fcom", "fcomp", "fsub", "fsubr", "fdiv", "fdivr"];
function arithmetic(rng, at) {
	const op = rng.below(8), name = ARITHMETIC[op], i = rng.below(8), mask = op === 2 || op === 3 ? M.NONE : M.X87_CC;
	switch (rng.below(7)) {
		case 0: return memory(rng, at, name + " m32", 32, 0xd8, op, "m32", mask);
		case 1: return memory(rng, at, name + " m64", 64, 0xdc, op, "m64", mask);
		case 2: return memory(rng, at, "fi" + name.slice(1) + " m16", 16, 0xde, op, "int", mask);
		case 3: return memory(rng, at, "fi" + name.slice(1) + " m32", 32, 0xda, op, "int", mask);
		case 4: return registers(name + " st, st(i)", [0xd8, 0xc0 + op * 8 + i], mask);
		// (DC D0+i and DC D8+i are undocumented aliases of FCOM and FCOMP; DE
		// D0+i and DE D8+i too, except FCOMPP)
		default: {
			const target = [0, 1, 4, 5, 6, 7][rng.below(6)], pop = rng.below(2);
			return registers(ARITHMETIC[[0, 1, , , 5, 4, 7, 6][target]] + (pop ? "p" : "") + " st(i), st", [pop ? 0xde : 0xdc, 0xc0 + target * 8 + i]);
		}
	}
}
function transfer(rng, at) {
	const i = rng.below(8);
	switch (rng.below(20)) {
		case 0: return memory(rng, at, "fld m32", 32, 0xd9, 0, "m32");
		case 1: return memory(rng, at, "fld m64", 64, 0xdd, 0, "m64");
		case 2: return memory(rng, at, "fld m80", 80, 0xdb, 5, "m80");
		case 3: return memory(rng, at, "fst m32", 32, 0xd9, 2);
		case 4: return memory(rng, at, "fstp m32", 32, 0xd9, 3);
		case 5: return memory(rng, at, "fst m64", 64, 0xdd, 2);
		case 6: return memory(rng, at, "fstp m64", 64, 0xdd, 3);
		case 7: return memory(rng, at, "fstp m80", 80, 0xdb, 7, undefined, M.X87_CC, RAW);
		case 8: return memory(rng, at, "fild m16", 16, 0xdf, 0, "int");
		case 9: return memory(rng, at, "fild m32", 32, 0xdb, 0, "int");
		case 10: return memory(rng, at, "fild m64", 64, 0xdf, 5, "int");
		case 11: return memory(rng, at, "fist m16", 16, 0xdf, 2);
		case 12: return memory(rng, at, "fist m32", 32, 0xdb, 2);
		case 13: return memory(rng, at, "fistp m16", 16, 0xdf, 3);
		case 14: return memory(rng, at, "fistp m32", 32, 0xdb, 3);
		case 15: return memory(rng, at, "fistp m64", 64, 0xdf, 7);
		case 16: { const [bits, op] = rng.pick([[16, 0xdf], [32, 0xdb], [64, 0xdd]]); return memory(rng, at, "fisttp m" + bits, bits, op, 1); }
		case 17: return rng.chance(0.5) ? memory(rng, at, "fbld", 80, 0xdf, 4, "bcd") : memory(rng, at, "fbstp", 80, 0xdf, 6);
		case 18: return registers("fld st(i)", [0xd9, 0xc0 + i], M.X87_CC, RAW);
		default: return rng.pick([
			() => registers("fst st(i)", [0xdd, 0xd0 + i], M.X87_CC, RAW), () => registers("fstp st(i)", [0xdd, 0xd8 + i], M.X87_CC, RAW), () => registers("fxch", [0xd9, 0xc8 + i], M.X87_CC, RAW),
		])();
	}
}
function other(rng, at) {
	const i = rng.below(8);
	const simple = {
		0xe0: "fchs", 0xe1: "fabs", 0xe4: "ftst", 0xe5: "fxam", 0xe8: "fld1", 0xe9: "fldl2t", 0xea: "fldl2e", 0xeb: "fldpi", 0xec: "fldlg2", 0xed: "fldln2", 0xee: "fldz",
		0xf4: "fxtract", 0xf5: "fprem1", 0xf6: "fdecstp", 0xf7: "fincstp", 0xf8: "fprem", 0xfa: "fsqrt", 0xfc: "frndint", 0xfd: "fscale",
	};
	const kind = rng.below(20);
	if (kind < 12) {
		const op = Number(rng.pick(Object.keys(simple)));
		return registers(simple[op], [0xd9, op], [0xe4, 0xe5, 0xf5, 0xf8].includes(op) ? M.NONE : M.X87_CC,
			// what v64 gets wrong here is predicted with every exception masked
			[0xe0, 0xe1, 0xe5].includes(op) ? RAW : { masked: (op >= 0xe8 && op <= 0xed) || [0xf4, 0xf5, 0xf8, 0xfd].includes(op) });
	}
	switch (kind) {
		case 12: return registers("fcomi/fucomi(p)", [rng.pick([0xdb, 0xdf]), (rng.below(2) ? 0xe8 : 0xf0) + i], (record) => (record.fcw & 1 ? M.NONE : M.FCOMI_UNMASKED));
		case 13: return registers("fcmovcc", [rng.pick([0xda, 0xdb]), 0xc0 + rng.below(4) * 8 + i]);
		case 14: return registers(...rng.pick([["fucom", [0xdd, 0xe0 + i]], ["fucomp", [0xdd, 0xe8 + i]], ["fucompp", [0xda, 0xe9]], ["fcompp", [0xde, 0xd9]]]), M.NONE);
		case 15: return registers("ffree", [0xdd, 0xc0 + i], M.X87_CC_ALL);
		case 16: return memory(rng, at, "fldcw", 16, 0xd9, 5, "cw", M.X87_CC_ALL);
		case 17: return memory(rng, at, "fnstcw", 16, 0xd9, 7, undefined, M.X87_CC_ALL);
		case 18: return rng.chance(0.5) ? registers("fnstsw ax", [0xdf, 0xe0]) : memory(rng, at, "fnstsw m16", 16, 0xdd, 7);
		default: return registers(...rng.pick([["fninit", [0xdb, 0xe3], M.NONE], ["fnclex", [0xdb, 0xe2]], ["fnop", [0xd9, 0xd0], M.X87_CC_ALL]]));
	}
}
/** The transcendental instructions, on arguments inside their defined ranges */
function transcendental(rng) {
	const small = (inputs, low, high) => [inputs.u64() | (1n << 63n), (inputs.below(2) << 15) | inputs.int(low, high)];
	const approx = { flags: 0, regs: [], fsw: 0x4700, x87_ulps: 2n, reasons: ["x87-approx"] };
	const test = (name, bytes, values) => {
		const t = registers(name, bytes, approx, { depth: 4, values });
		return { ...t, input(record, inputs) { t.input(record, inputs); record.fcw = 0x37f; record.fsw &= 0x3800; } };
	};
	switch (rng.below(5)) {
		case 0: return test("f2xm1", [0xd9, 0xf0], (r) => small(r, 0x3fff - 40, 0x3ffe));
		case 1: return test("fyl2x", [0xd9, 0xf1], (r) => { const [m, e] = small(r, 0x3ff0, 0x400e); return [m, e & 0x7fff]; });
		case 2: return test("fpatan", [0xd9, 0xf3], (r) => small(r, 0x3ff0, 0x400e));
		case 3: return test("fyl2xp1", [0xd9, 0xf9], (r) => small(r, 0x3fff - 30, 0x3ffc));
		// (below pi/4: no argument reduction, whose 66-bit pi is documented separately)
		default: return test(...rng.pick([["fsin", [0xd9, 0xfe]], ["fcos", [0xd9, 0xff]], ["fsincos", [0xd9, 0xfb]], ["fptan", [0xd9, 0xf2]]]), (r) => small(r, 0x3fff - 20, 0x3ffd));
	}
}

export const GROUPS = { "x87-arithmetic": arithmetic, "x87-transfer": transfer, "x87-other": other, "x87-transcendental": transcendental };
