// Integer groups. A generator returns { name, bytes, input(record, rng), mask }
// for one encoding; `mask` is a mask or a function of the input record.
import { encode, imm8, imm16, imm32, imm64, memory_operand } from "../asm.mjs";
import * as M from "../masks.mjs";
import { base_input, integer, operand_address, poke } from "../values.mjs";
import { L } from "../layout.mjs";

const SIZES = [8, 16, 32, 64];
const CC = ["o", "no", "b", "ae", "e", "ne", "be", "a", "s", "ns", "p", "np", "l", "ge", "le", "g"];

/** Prefixes and REX.W of an operand size, now and then with a redundant one */
export function size_fields(rng, bits) {
	const fields = { prefixes: bits === 16 ? [0x66] : [], w: bits === 64 ? 1 : 0, rex: rng.chance(0.12) };
	if (bits === 64 && rng.chance(0.03)) fields.prefixes = [0x66];        // REX.W wins over 66
	return fields;
}
const immediate = (rng, bits) => {
	const v = Number(BigInt.asIntN(32, integer(rng)));
	return bits === 8 ? imm8(v) : bits === 16 ? imm16(v) : imm32(v);
};

/**
 * One instruction with a ModRM operand of `bits`: a register, or memory with
 * chance `memory`. `spec` holds the encode() fields; `setup(record, rng,
 * address)` may refine the input.
 */
export function modrm_test(rng, at, name, bits, spec, { memory = 0.5, lock = false, avoid = [], mask = M.NONE, setup, align = 1, faults = true, type = "q", need_memory = false, low = false } = {}) {
	let operand = null;
	let rm = rng.below(16);
	if (need_memory || rng.chance(memory)) {
		const fixed = operand_address(rng, bits / 8, { align, faults: false });
		operand = memory_operand(rng, { avoid, fixed });
		rm = operand.rm;
	}
	const fields = { ...spec, at, rm };
	if (lock && operand && rng.chance(0.5)) fields.prefixes = [0xf0, ...(spec.prefixes || [])];
	const bytes = encode(fields);
	return {
		name: (fields.prefixes?.includes(0xf0) ? "lock " : "") + name,
		bytes,
		rm,
		mask: typeof mask === "function" ? (record) => mask(record, rm) : mask,
		input(record, inputs) {
			base_input(record, inputs, type);
			let address;
			if (operand) address = operand.place ? operand.place(record, operand_address(inputs, bits / 8, { align, faults }), inputs) : operand.fixed;
			setup?.(record, inputs, address, rm);
		},
	};
}

const ALU = ["add", "or", "adc", "sbb", "and", "sub", "xor", "cmp"];
function alu(rng, at) {
	const bits = rng.pick(SIZES), wide = bits === 8 ? 0 : 1;
	const fields = size_fields(rng, bits);
	const reg = rng.below(16);
	const kind = rng.below(12);
	if (kind < 8) {
		const op = rng.below(8), mask = [1, 4, 6].includes(op) ? M.LOGIC : M.NONE, name = `${ALU[op]}${bits}`;
		const lockable = op !== 7;
		switch (rng.below(5)) {
			case 0: return modrm_test(rng, at, name, bits, { ...fields, op: op * 8 + wide, reg }, { mask, lock: lockable });
			case 1: return modrm_test(rng, at, name, bits, { ...fields, op: op * 8 + 2 + wide, reg }, { mask });
			case 2: return modrm_test(rng, at, name, bits, { ...fields, op: 0x80 + wide, reg: op, imm: immediate(rng, bits) }, { mask, lock: lockable });
			case 3: return modrm_test(rng, at, name, bits, { ...fields, op: wide ? 0x83 : 0x80, reg: op, imm: imm8(rng.u32()) }, { mask, lock: lockable });
			default: return plain(name, encode({ ...fields, op: op * 8 + 4 + wide, imm: immediate(rng, bits) }), mask);
		}
	}
	if (kind === 8) {
		if (rng.chance(0.5)) return modrm_test(rng, at, `test${bits}`, bits, { ...fields, op: 0x84 + wide, reg }, { mask: M.LOGIC });
		if (rng.chance(0.3)) return plain(`test${bits}`, encode({ ...fields, op: 0xa8 + wide, imm: immediate(rng, bits) }), M.LOGIC);
		return modrm_test(rng, at, `test${bits}`, bits, { ...fields, op: 0xf6 + wide, reg: 0, imm: immediate(rng, bits) }, { mask: M.LOGIC });
	}
	if (kind === 9) return modrm_test(rng, at, `not${bits}`, bits, { ...fields, op: 0xf6 + wide, reg: 2 }, { lock: true });
	if (kind === 10) return modrm_test(rng, at, `neg${bits}`, bits, { ...fields, op: 0xf6 + wide, reg: 3 }, { lock: true });
	const down = rng.below(2);
	return modrm_test(rng, at, `${down ? "dec" : "inc"}${bits}`, bits, { ...fields, op: 0xfe + wide, reg: down }, { lock: true });
}
/** An instruction without a ModRM operand */
export const plain = (name, bytes, mask = M.NONE, setup, type) => ({
	name, bytes, mask,
	input(record, inputs) { base_input(record, inputs, type); setup?.(record, inputs); },
});

const SHIFTS = ["rol", "ror", "rcl", "rcr", "shl", "shr", "sal", "sar"];
function shift(rng, at) {
	const cl = (record) => Number(record.gpr(1) & 0xffn);
	const count_input = (record, inputs) => record.set_gpr(1, (record.gpr(1) & ~0xffn) | BigInt(inputs.chance(0.6) ? inputs.below(70) : inputs.below(256)));
	if (rng.chance(0.22)) {
		const bits = rng.pick([16, 32, 64]), right = rng.below(2), by_cl = rng.below(2), count = rng.chance(0.6) ? rng.below(66) : rng.below(256);
		return modrm_test(rng, at, `${right ? "shrd" : "shld"}${bits}`, bits,
			{ ...size_fields(rng, bits), map: 1, op: (right ? 0xac : 0xa4) + by_cl, reg: rng.below(16), imm: by_cl ? [] : imm8(count) }, {
				avoid: by_cl ? [1] : [],
				mask: (record, rm) => M.double_shift(bits, by_cl ? cl(record) : count, typeof rm === "number" ? rm : -1),
				setup: by_cl ? count_input : undefined,
			});
	}
	const bits = rng.pick(SIZES), wide = bits === 8 ? 0 : 1, kind = rng.below(8), form = rng.below(3);
	const count = rng.chance(0.6) ? rng.below(66) : rng.below(256);
	return modrm_test(rng, at, `${SHIFTS[kind]}${bits}`, bits,
		{ ...size_fields(rng, bits), op: [0xc0, 0xd0, 0xd2][form] + wide, reg: kind, imm: form === 0 ? imm8(count) : [] }, {
			avoid: form === 2 ? [1] : [],
			mask: (record) => M.shift(kind, bits, form === 0 ? count : form === 1 ? 1 : cl(record)),
			setup: form === 2 ? count_input : undefined,
		});
}

function muldiv(rng, at) {
	const bits = rng.pick(SIZES), wide = bits === 8 ? 0 : 1, fields = size_fields(rng, bits);
	const kind = rng.below(8);
	if (kind >= 6) {
		const size = bits === 8 ? 32 : bits, f = bits === 8 ? size_fields(rng, 32) : fields;
		if (kind === 6) return modrm_test(rng, at, `imul2_${size}`, size, { ...f, map: 1, op: 0xaf, reg: rng.below(16) }, { mask: M.MUL });
		const short = rng.chance(0.5);
		return modrm_test(rng, at, `imul3_${size}`, size, { ...f, op: short ? 0x6b : 0x69, reg: rng.below(16), imm: short ? imm8(rng.u32()) : immediate(rng, size) }, { mask: M.MUL });
	}
	if (kind < 2) return modrm_test(rng, at, `${kind ? "imul1_" : "mul"}${bits}`, bits, { ...fields, op: 0xf6 + wide, reg: 4 + kind }, { mask: M.MUL });
	const signed = kind & 1;
	const N = BigInt(bits);
	return modrm_test(rng, at, `${signed ? "idiv" : "div"}${bits}`, bits, { ...fields, op: 0xf6 + wide, reg: 6 + signed }, {
		mask: M.DIV, avoid: [0, 2],
		setup(record, inputs, address, rm) {
			// mostly dividends whose quotient fits: q * d + r
			if (inputs.chance(0.2)) return;
			const cast = signed ? BigInt.asIntN : BigInt.asUintN;
			let d = cast(bits, integer(inputs));
			const q = cast(bits, integer(inputs));
			const r = d === 0n ? 0n : cast(bits, integer(inputs)) % d;
			let n = q * d + r;
			if (signed && r !== 0n && n < 0n !== r < 0n) n -= r;                  // the remainder has the dividend's sign
			if (typeof rm === "number") {
				if (rm === 0 || rm === 2 || rm === 4 || (bits === 8 && rm >= 4 && rm < 8)) return;
				record.set_gpr(rm, bits === 64 ? d : (record.gpr(rm) & ~((1n << N) - 1n)) | BigInt.asUintN(bits, d));
			} else if (address < 0x800000000000) poke(record, address, d, bits / 8);
			if (bits === 8) record.set_gpr(0, (record.gpr(0) & ~0xffffn) | BigInt.asUintN(16, n));
			else {
				const keep = bits === 64 ? 0n : ~((1n << N) - 1n);
				record.set_gpr(0, (record.gpr(0) & keep) | BigInt.asUintN(bits, n));
				record.set_gpr(2, (record.gpr(2) & keep) | BigInt.asUintN(bits, n >> N));
			}
		},
	});
}

function bits_group(rng, at) {
	const bits = rng.pick([16, 32, 64]), fields = size_fields(rng, bits);
	const kind = rng.below(10);
	if (kind < 4) {
		const op = rng.below(4), name = ["bt", "bts", "btr", "btc"][op];
		if (rng.chance(0.4)) return modrm_test(rng, at, `${name}${bits}i`, bits, { ...fields, map: 1, op: 0xba, reg: 4 + op, imm: imm8(rng.u32()) }, { mask: M.BT, lock: op > 0 });
		const reg = rng.below(16);
		return modrm_test(rng, at, `${name}${bits}`, bits, { ...fields, map: 1, op: 0xa3 + op * 8, reg }, {
			mask: M.BT, lock: op > 0, avoid: [reg], faults: false,
			// a register bit offset reaches outside the operand: keep it in the window
			setup(record, inputs, address) {
				if (address === undefined) return;
				const from = address - (address >= L.WINDOW_HIGH ? L.WINDOW_HIGH : L.WINDOW_LOW) - L.WIN_A_OFFSET, size = bits / 8;
				const unit = from + size <= L.WIN_A_SIZE ? inputs.int(-Math.floor(from / size), Math.floor((L.WIN_A_SIZE - from - size) / size)) : 0;
				const offset = BigInt(unit * bits + inputs.below(bits));
				record.set_gpr(reg, bits === 64 ? offset : (inputs.u64() & ~((1n << BigInt(bits)) - 1n)) | BigInt.asUintN(bits, offset));
			},
		});
	}
	const reg = rng.below(16);
	if (kind < 6) {
		const reverse = kind & 1;
		const source = (record, rm) => {
			if (typeof rm === "number") return BigInt.asUintN(bits, record.gpr(rm)) === 0n;
			return null;
		};
		let address_of = new WeakMap();
		return modrm_test(rng, at, `${reverse ? "bsr" : "bsf"}${bits}`, bits, { ...fields, map: 1, op: 0xbc + reverse, reg }, {
			mask: (record, rm) => M.bit_scan(source(record, rm) ?? address_of.get(record.bytes.buffer)?.get(record.bytes.byteOffset) ?? false, reg),
			setup(record, inputs, address, rm) {
				if (typeof rm === "number") return;
				// a zero source now and then; the mask needs to know
				const zero = inputs.chance(0.15) && address < 0x800000000000;
				if (zero) poke(record, address, 0n, bits / 8);
				else if (address < 0x800000000000) poke(record, address, integer(inputs) | (1n << BigInt(inputs.below(bits))), bits / 8);
				if (!address_of.has(record.bytes.buffer)) address_of.set(record.bytes.buffer, new Map());
				address_of.get(record.bytes.buffer).set(record.bytes.byteOffset, zero);
			},
		});
	}
	const f3 = { ...fields, prefixes: [...fields.prefixes, 0xf3] };
	if (kind === 6) return { ...modrm_test(rng, at, `tzcnt${bits}`, bits, { ...f3, map: 1, op: 0xbc, reg }, { mask: M.TZCNT }), feature: "BMI1" };
	if (kind === 7) return { ...modrm_test(rng, at, `lzcnt${bits}`, bits, { ...f3, map: 1, op: 0xbd, reg }, { mask: M.TZCNT }), feature: "LZCNT" };
	if (kind === 8) return { ...modrm_test(rng, at, `popcnt${bits}`, bits, { ...f3, map: 1, op: 0xb8, reg }), feature: "POPCNT" };
	const size = rng.pick(SIZES);
	const source = size_fields(rng, size);
	return { ...modrm_test(rng, at, `crc32_${size}`, size, { ...source, prefixes: [...source.prefixes, 0xf2], map: 2, op: size === 8 ? 0xf0 : 0xf1, reg }), feature: "SSE4.2" };
}

function bmi(rng, at) {
	const w = rng.below(2), bits = w ? 64 : 32, reg = rng.below(16), v = rng.below(16);
	const vex = (pp, map, op, extra = {}) => ({ map, op, reg, w, vex: { l: 0, pp, v }, ...extra });
	const make = (name, feature, spec, mask) => ({ ...modrm_test(rng, at, name + bits, bits, spec, { mask }), feature });
	switch (rng.below(11)) {
		case 0: return make("andn", "BMI1", vex(0, 2, 0xf2), M.BMI);
		case 1: return make("bextr", "BMI1", vex(0, 2, 0xf7), M.BEXTR);
		case 2: return make("blsr", "BMI1", vex(0, 2, 0xf3, { reg: 1 }), M.BMI);
		case 3: return make("blsmsk", "BMI1", vex(0, 2, 0xf3, { reg: 2 }), M.BMI);
		case 4: return make("blsi", "BMI1", vex(0, 2, 0xf3, { reg: 3 }), M.BMI);
		case 5: return make("bzhi", "BMI2", vex(0, 2, 0xf5), M.BMI);
		case 6: return make("mulx", "BMI2", vex(3, 2, 0xf6));
		case 7: return make("pdep", "BMI2", vex(3, 2, 0xf5));
		case 8: return make("pext", "BMI2", vex(2, 2, 0xf5));
		case 9: return make("rorx", "BMI2", { map: 3, op: 0xf0, reg, w, vex: { l: 0, pp: 3, v: 0 }, imm: imm8(rng.u32()) });
		default: { const pp = rng.int(1, 3); return make([, "shlx", "sarx", "shrx"][pp], "BMI2", vex(pp, 2, 0xf7)); }
	}
}

function moves(rng, at) {
	const bits = rng.pick(SIZES), wide = bits === 8 ? 0 : 1, fields = size_fields(rng, bits), reg = rng.below(16);
	const big = bits === 8 ? 32 : bits, big_fields = bits === 8 ? size_fields(rng, 32) : fields;
	const cc = rng.below(16);
	switch (rng.below(16)) {
		case 0: return modrm_test(rng, at, `mov${bits}`, bits, { ...fields, op: 0x88 + wide + 2 * rng.below(2), reg });
		case 1: return modrm_test(rng, at, `mov${bits}i`, bits, { ...fields, op: 0xc6 + wide, reg: 0, imm: immediate(rng, bits) });
		case 2: return plain(`mov${bits}ri`, encode({ ...fields, op: bits === 8 ? 0xb0 : 0xb8, low: reg, imm: bits === 64 ? imm64(integer(rng)) : immediate(rng, bits) }));
		case 3: return modrm_test(rng, at, `lea${big}`, 64, { ...big_fields, op: 0x8d, reg }, { need_memory: true });
		case 4: return modrm_test(rng, at, `movsxd${big}`, big === 16 ? 16 : 32, { ...big_fields, op: 0x63, reg });
		case 5: return modrm_test(rng, at, `xchg${bits}`, bits, { ...fields, op: 0x86 + wide, reg }, { lock: true });
		case 6: return plain(`xchg${big}a`, encode({ ...big_fields, op: 0x90, low: reg }));
		case 7: case 8: {
			const signed = rng.below(2), from = rng.below(2);
			return modrm_test(rng, at, `${signed ? "movsx" : "movzx"}${big}_${from ? 16 : 8}`, from ? 16 : 8, { ...big_fields, map: 1, op: 0xb6 + from + signed * 8, reg });
		}
		case 9: case 10: return modrm_test(rng, at, `cmov${CC[cc]}${big}`, big, { ...big_fields, map: 1, op: 0x40 + cc, reg });
		case 11: case 12: return modrm_test(rng, at, `set${CC[cc]}`, 8, { rex: rng.chance(0.2), map: 1, op: 0x90 + cc, reg: rng.below(8) });
		case 13: return rng.chance(0.5) ? plain(`cbw${big}`, encode({ ...big_fields, op: 0x98 })) : plain(`cwd${big}`, encode({ ...big_fields, op: 0x99 }));
		case 14: {
			if (rng.chance(0.4)) return plain(`bswap${bits === 64 ? 64 : 32}`, encode({ w: bits === 64 ? 1 : 0, map: 1, op: 0xc8, low: reg }));
			// (66 with REX.W is not a listed MOVBE form, and #UD on real processors)
			return { ...modrm_test(rng, at, `movbe${big}`, big, { ...big_fields, prefixes: big === 16 ? [0x66] : [], map: 2, op: 0xf0 + rng.below(2), reg }, { need_memory: true }), feature: "MOVBE" };
		}
		default: {
			const op = rng.pick([0x9e, 0x9f, 0xf5, 0xf8, 0xf9]);
			if (rng.chance(0.6)) return plain({ 0x9e: "sahf", 0x9f: "lahf", 0xf5: "cmc", 0xf8: "clc", 0xf9: "stc" }[op], [op]);
			if (rng.chance(0.3)) return modrm_test(rng, at, `movnti${bits === 64 ? 64 : 32}`, bits === 64 ? 64 : 32, { w: bits === 64 ? 1 : 0, map: 1, op: 0xc3, reg }, { need_memory: true });
			// MOV with a 64-bit absolute address
			const store = rng.below(2), address = operand_address(rng, bits / 8, { faults: false });
			return plain(`mov${bits}moffs`, encode({ ...fields, op: 0xa0 + wide + 2 * store, imm: imm64(address) }));
		}
	}
}

function atomic(rng, at) {
	const bits = rng.pick(SIZES), wide = bits === 8 ? 0 : 1, fields = size_fields(rng, bits), reg = rng.below(16);
	const kind = rng.below(5);
	if (kind === 0) return modrm_test(rng, at, `xadd${bits}`, bits, { ...fields, map: 1, op: 0xc0 + wide, reg }, { lock: true, memory: 0.7 });
	if (kind < 3) return modrm_test(rng, at, `cmpxchg${bits}`, bits, { ...fields, map: 1, op: 0xb0 + wide, reg }, {
		lock: true, memory: 0.7, avoid: [0],
		setup(record, inputs, address, rm) {                                       // equal half of the time
			if (inputs.chance(0.5)) return;
			if (typeof rm === "number") { if (rm !== 4) record.set_gpr(rm, inputs.chance(0.5) ? record.gpr(0) : record.gpr(0) ^ (1n << 40n)); }
			else if (address < 0x800000000000) poke(record, address, record.gpr(0), bits / 8);
		},
	});
	const pair = rng.below(2);
	const half = pair ? 8 : 4;
	return modrm_test(rng, at, pair ? "cmpxchg16b" : "cmpxchg8b", half * 16, { w: pair, map: 1, op: 0xc7, reg: 1 }, {
		lock: true, need_memory: true, avoid: [0, 1, 2, 3], align: pair ? 16 : 1,
		setup(record, inputs, address) {
			if (inputs.chance(0.5) || address >= 0x800000000000) return;
			poke(record, address, record.gpr(0), half);
			poke(record, address + half, record.gpr(2), half);
		},
	});
}

const STRINGS = [["movs", 0xa4, 3], ["cmps", 0xa6, 3], ["stos", 0xaa, 1], ["lods", 0xac, 2], ["scas", 0xae, 1]];
function strings(rng) {
	const [name, op, uses] = rng.pick(STRINGS), bits = rng.pick(SIZES), size = bits / 8;
	const compares = name === "cmps" || name === "scas";
	const repeat = rng.chance(0.75) ? (compares && rng.below(2) ? 0xf2 : 0xf3) : 0;
	const a32 = rng.chance(0.12);
	const fields = size_fields(rng, bits);
	fields.prefixes = [...(a32 ? [0x67] : []), ...fields.prefixes, ...(repeat ? [repeat] : [])];
	return plain(`${repeat === 0xf2 ? "repne " : repeat ? "rep " : ""}${name}${bits}${a32 ? " a32" : ""}`, encode({ ...fields, op: op + (bits === 8 ? 0 : 1) }), M.NONE,
		(record, inputs) => {
			const down = inputs.chance(0.3);
			if (down) record.rflags |= 0x400;
			let count = repeat ? inputs.pick([0, 1, 2, 3, inputs.below(32), inputs.below(Math.floor(128 / size))]) : 1;
			// one alias for both operands: through two, this host's fast strings
			// miss the overlap and copy as if there were none. And at most one
			// operand faults: which of two faults comes first is not specified
			const base = a32 || inputs.chance(0.3) ? L.WINDOW_LOW : L.WINDOW_HIGH;
			let faulting = false;
			const place = () => {
				const span = Math.max(count, 1) * size;
				// up into the absent page: the string stops there with the elements before it done
				if (!down && !faulting && inputs.chance(0.12)) { faulting = true; return base + L.WINDOW_SIZE - Math.min(64, Math.max(0, span - inputs.below(span + 1))); }
				const first = base + L.WIN_A_OFFSET + inputs.below(L.WIN_A_SIZE - span + 1);
				return down ? first + span - size : first;
			};
			const upper = () => (a32 ? inputs.u64() << 32n : 0n);
			if (uses & 2) record.set_gpr(6, BigInt(place()) | upper());
			if (uses & 1) record.set_gpr(7, BigInt(place()) | upper());
			if (repeat) record.set_gpr(1, BigInt(count) | upper());
			if (compares && inputs.chance(0.7)) {
				// long runs of equal elements, with one that differs
				const value = integer(inputs), odd = inputs.below(40);
				for (let i = 0; i < L.WIN_A_SIZE / 8; i++) record.view.setBigUint64(L.REC_WIN_A + i * 8, inputs.chance(0.05) ? integer(inputs) : BigInt.asUintN(64, (value & 0xffn) * 0x0101010101010101n), true);
				for (let i = 0; i < L.WIN_B_SIZE / 8; i++) record.view.setBigUint64(L.REC_WIN_B + i * 8, BigInt.asUintN(64, (value & 0xffn) * 0x0101010101010101n), true);
				record.view.setUint8(L.REC_WIN_A + 128 + odd, inputs.u32() & 255);
				record.set_gpr(0, BigInt.asUintN(64, (value & 0xffn) * 0x0101010101010101n));
			}
		});
}

function stack_and_branches(rng, at) {
	const marker = [0xb8, ...imm32(0x600d600d)];                           // mov eax, imm32: skipped or not
	const cc = rng.below(16), kind = rng.below(14), reg = rng.below(16), short = rng.chance(0.2);
	const p66 = short ? [0x66] : [], size = short ? 2 : 8;
	const at_stack = (record, value) => poke(record, Number(record.gpr(4)), value, 8);
	switch (kind) {
		case 0: return plain(`push${size * 8}`, encode({ prefixes: p66, op: 0x50, low: reg }));
		case 1: return plain(`pop${size * 8}`, encode({ prefixes: p66, op: 0x58, low: reg }));
		case 2: return plain(`push${size * 8}i`, rng.below(2) ? [...p66, 0x6a, rng.u32() & 255] : [...p66, 0x68, ...(short ? imm16(rng.u32()) : imm32(rng.u32()))]);
		case 3: return modrm_test(rng, at, `push${size * 8}m`, size * 8, { prefixes: p66, op: 0xff, reg: 6 }, { need_memory: true, avoid: [4] });
		case 4: return modrm_test(rng, at, `pop${size * 8}m`, size * 8, { prefixes: p66, op: 0x8f, reg: 0 }, { need_memory: true, avoid: [4] });
		case 5: return plain("pushfq", [...p66, 0x9c]);
		case 6: return plain("popfq", [...p66, 0x9d], M.NONE, (record, inputs) => at_stack(record, 0x202n | BigInt(inputs.u32() & 0xcd5)));
		case 7: return plain("enter/leave", rng.below(2) ? [0xc8, rng.below(64), 0, rng.pick([0, 0, 1, 2, 3])] : [0xc9], M.NONE,
			(record, inputs) => record.set_gpr(5, record.gpr(4) + BigInt(inputs.int(-4, 4) * 8)));
		case 8: case 9: return plain(`j${CC[cc]}`, [...(short ? [0x0f, 0x80 + cc, ...imm32(5)] : [0x70 + cc, 5]), ...marker]);
		case 10: {
			const op = rng.pick([0xe0, 0xe1, 0xe2, 0xe3]), a32 = rng.chance(0.3);
			return plain({ 0xe0: "loopne", 0xe1: "loope", 0xe2: "loop", 0xe3: "jrcxz" }[op] + (a32 ? " a32" : ""), [...(a32 ? [0x67] : []), op, 5, ...marker], M.NONE,
				(record, inputs) => record.set_gpr(1, inputs.pick([0n, 1n, 2n, 1n << 32n, (1n << 32n) + 1n, 0xffffffffffffffffn])));
		}
		case 11: return plain("call rel32", [0xe8, ...imm32(5), ...marker]);
		case 12: {
			const call = rng.below(2), target = rng.pick([1, 2, 3, 6, 7, 8, 9, 12, 13]);
			const bytes = [...encode({ op: 0xff, reg: call ? 2 : 4, rm: target })];
			return plain(call ? "call r64" : "jmp r64", [...bytes, ...marker], M.NONE, (record) => record.set_gpr(target, at + bytes.length + marker.length));
		}
		default: {
			const extra = rng.below(2), bytes = extra ? [0xc2, ...imm16(rng.below(4) * 8)] : [0xc3];
			return plain("ret", [...bytes, ...marker], M.NONE, (record) => at_stack(record, at + bytes.length + marker.length));
		}
	}
}

export const GROUPS = { alu, shift, muldiv, bits: bits_group, bmi, moves, atomic, strings, control: stack_and_branches };
