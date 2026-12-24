// Input values: boundary cases first, random bits second.
import { L, FLAG } from "./layout.mjs";
import { Record } from "./batch.mjs";

const { CF, PF, AF, ZF, SF, OF, IF } = FLAG;
const INTEGERS = [
	0n, 1n, 2n, 0x7fn, 0x80n, 0xffn, 0x100n, 0x7fffn, 0x8000n, 0xffffn, 0x10000n, 0x7fffffffn, 0x80000000n, 0xffffffffn,
	0x100000000n, 0x7fffffffffffffffn, 0x8000000000000000n, 0xffffffffffffffffn, 0xfffffffffffffffen, 0xffffffff80000000n,
	0xffffffffffff8000n, 0xffffffffffffff80n, 0x5555555555555555n, 0xaaaaaaaaaaaaaaaan, 0x8000000080000000n, 0x80008000_80008000n, 0x8080808080808080n,
];
export function integer(rng) {
	switch (rng.below(6)) {
		case 0: case 1: return rng.pick(INTEGERS);
		case 2: return BigInt(rng.below(256));
		case 3: return 1n << BigInt(rng.below(64));
		case 4: return BigInt.asUintN(64, BigInt.asIntN(64, rng.u64()) >> BigInt(rng.below(64)));
		default: return rng.u64();
	}
}

const F32 = [
	0, 0x80000000, 1, 0x80000001, 0x007fffff, 0x807fffff, 0x00800000, 0x80800000, 0x7f7fffff, 0xff7fffff, 0x3f800000, 0xbf800000,
	0x3f800001, 0x3f7fffff, 0x3f000000, 0x40000000, 0x3fc00000, 0x40200000, 0xc0200000, 0x7f800000, 0xff800000, 0x7fc00000, 0xffc00000,
	0x7fc12345, 0x7f812345, 0xff812345, 0x7fffffff, 0x4effffff, 0x4f000000, 0xcf000000, 0xcf000001, 0x4f800000, 0x5effffff, 0x5f000000, 0xdf000000,
	0x4b000001, 0x4b800001, 0x3effffff, 0x46fffe00, 0x47000000, 0x33800000, 0x33800001, 0x00000200, 0x477fe000, 0x47800000, 0x38800000, 0x387fc000, 0x33000000,
];
const F64 = [
	0n, 1n << 63n, 1n, (1n << 63n) | 1n, 0x000fffffffffffffn, 0x0010000000000000n, 0x8010000000000000n, 0x7fefffffffffffffn, 0xffefffffffffffffn,
	0x3ff0000000000000n, 0xbff0000000000000n, 0x3ff0000000000001n, 0x3fefffffffffffffn, 0x3fe0000000000000n, 0x3ff8000000000000n, 0x4004000000000000n, 0xc004000000000000n,
	0x7ff0000000000000n, 0xfff0000000000000n, 0x7ff8000000000000n, 0xfff8000000000000n, 0x7ff8000012345678n, 0x7ff0000012345678n, 0xfff4000000000001n, 0x7fffffffffffffffn,
	0x41dfffffffc00000n, 0x41dfffffffe00000n, 0x41e0000000000000n, 0xc1e0000000000000n, 0xc1e0000000200000n, 0xc1e0000000100000n, 0x43dfffffffffffffn, 0x43e0000000000000n, 0xc3e0000000000000n,
	0x43efffffffffffffn, 0x4330000000000001n, 0x4340000000000001n, 0x3fdfffffffffffffn, 0x47efffffe0000000n, 0x47effffff0000000n, 0x3810000000000000n, 0x380fffffffffffffn,
	0x36a0000000000000n, 0x3690000000000000n, 0x3690000000000001n, 0x47f0000000000000n,
];
export function float32(rng) {
	switch (rng.below(8)) {
		case 0: case 1: case 2: return rng.pick(F32) >>> 0;
		case 3: return rng.u32();
		case 4: return ((rng.u32() & 0x807fffff) | (rng.int(120, 134) << 23)) >>> 0;      // near 1
		case 5: return ((rng.u32() & 0x80000000) | (rng.int(127, 190) << 23) | (rng.u32() & 0x7fffff & ~((1 << rng.below(23)) - 1))) >>> 0;   // few bits
		case 6: return (rng.u32() & 0x807fffff) >>> 0;                                      // denormal
		default: return ((rng.u32() & 0x80ffffff) | (rng.pick([0, 0x7e]) << 24)) >>> 0;     // near the limits
	}
}
export function float64(rng) {
	const sign = BigInt(rng.below(2)) << 63n, fraction = rng.u64() & 0xfffffffffffffn;
	switch (rng.below(8)) {
		case 0: case 1: case 2: return rng.pick(F64);
		case 3: return rng.u64();
		case 4: return sign | (BigInt(rng.int(1016, 1030)) << 52n) | fraction;
		case 5: return sign | (BigInt(rng.int(1023, 1090)) << 52n) | (fraction & ~((1n << BigInt(rng.below(52))) - 1n));
		case 6: return sign | fraction;
		default: return sign | (BigInt(rng.pick([1, 2, 0x7fd, 0x7fe, 0x380, 0x381, 0x36a, 0x47e])) << 52n) | fraction;
	}
}
/** [significand, sign and exponent] of an 80-bit value */
export function float80(rng) {
	const sign = rng.below(2) << 15, m = rng.u64(), J = 1n << 63n;
	switch (rng.below(14)) {
		case 0: return [0n, sign];
		case 1: return [J, sign | 0x3fff];
		case 2: return [J, sign | 0x7fff];                                   // infinity
		case 3: return [m | (3n << 62n), sign | 0x7fff];                     // QNaN
		case 4: return [(m & ~(3n << 62n)) | J | 1n, sign | 0x7fff];         // SNaN
		case 5: return [m & ~J, sign];                                       // denormal
		case 6: return [m | J, sign | rng.pick([0, 1, 0x7ffe, 0x3c01, 0x3c00, 0x3bcd, 0x43fe, 0x43ff, 0x3f81, 0x3f80, 0x3f6a, 0x407e, 0x407f])];
		case 7: return [m & ~J, sign | rng.int(1, 0x7fff)];                  // unnormal, pseudo-NaN: unsupported
		case 8: return [(m | J) & ~((1n << BigInt(rng.below(63))) - 1n), sign | rng.int(0x3fff, 0x4040)];
		case 9: return [rng.pick([J, J | 1n, J | 0x400n, J | 0x3ffn, J | 0x401n, J | (1n << 39n), 0xffffffffffffffffn, 0xfffffffffffffc00n, 0xffffffffffffffffn << 39n & 0xffffffffffffffffn]), sign | rng.int(0x3ff0, 0x4010)];
		default: return [m | J, sign | rng.int(0x3ff0, 0x400e)];
	}
}

/** Related values: operands that are equal, cancel, or carry through every bit */
export function related(rng, value) {
	switch (rng.below(5)) {
		case 0: case 1: return value;
		case 2: return BigInt.asUintN(64, ~value);
		case 3: return BigInt.asUintN(64, -value);
		default: return BigInt.asUintN(64, value + (rng.chance(0.5) ? 1n : -1n));
	}
}

/** Status flags at random, IF as in any process, DF clear */
export const status_flags = (rng) => 0x202 | (rng.u32() & (CF | PF | AF | ZF | SF | OF));

/** `types`: how each 32-byte half of the vector registers is filled */
export function fill_lanes(rng, view, at, bytes, type) {
	if (type === "ps") for (let i = 0; i < bytes; i += 4) view.setUint32(at + i, float32(rng), true);
	else if (type === "pd") for (let i = 0; i < bytes; i += 8) view.setBigUint64(at + i, float64(rng), true);
	else if (type === "ph") for (let i = 0; i < bytes; i += 2) view.setUint16(at + i, rng.chance(0.4) ? rng.pick([0, 0x8000, 1, 0x3ff, 0x400, 0x7bff, 0x7c00, 0xfc00, 0x7e00, 0x7c01, 0xfe01, 0x3c00]) : rng.u32() & 0xffff, true);
	else if (type === "d") for (let i = 0; i < bytes; i += 4) view.setUint32(at + i, Number(integer(rng) & 0xffffffffn), true);
	else if (type === "w") for (let i = 0; i < bytes; i += 2) view.setUint16(at + i, rng.chance(0.5) ? rng.pick([0, 1, 0x7fff, 0x8000, 0xffff, 0xff, 0x80, 0x7f, 0xff80]) : rng.u32() & 0xffff, true);
	else if (type === "b") for (let i = 0; i < bytes; i++) view.setUint8(at + i, rng.chance(0.4) ? rng.pick([0, 1, 0x7f, 0x80, 0xff, 0x0f, 0x10]) : rng.u32() & 0xff);
	else for (let i = 0; i < bytes; i += 8) view.setBigUint64(at + i, integer(rng), true);
}

/** The state every test starts from; a test then overwrites what it needs */
export function base_input(record, rng, vector_type = "q") {
	for (let i = 0; i < 16; i++) record.set_gpr(i, i > 0 && rng.chance(0.3) ? related(rng, record.gpr(rng.below(i))) : integer(rng));
	record.set_gpr(4, stack_pointer(rng));
	record.rflags = status_flags(rng);
	record.fcw = 0x37f;
	record.mxcsr = 0x1f80;
	for (let i = 0; i < 8; i++) {
		const [m, e] = float80(rng);
		record.view.setBigUint64(Record.st(i), m, true);
		record.view.setUint16(Record.st(i) + 8, e, true);
	}
	const ymm = rng.chance(0.5);
	for (let i = 0; i < 16; i++) {
		fill_lanes(rng, record.view, Record.xmm(i), 16, vector_type);
		if (ymm) fill_lanes(rng, record.view, Record.ymm_high(i), 16, vector_type);
	}
	for (const [at, size] of [[L.REC_WIN_A, L.WIN_A_SIZE], [L.REC_WIN_B, L.WIN_B_SIZE]]) fill_lanes(rng, record.view, at, size, vector_type);
}
/** A stack pointer with room on both sides within window A */
export const stack_pointer = (rng) => (rng.chance(0.7) ? L.WINDOW_HIGH : L.WINDOW_LOW) + L.WIN_A_OFFSET + 96 + rng.below(9) * 8;

/**
 * The address of a `size`-byte operand in the windows: anywhere, across the
 * page boundary, at the end of the last page, or (`faults`) partly on the
 * absent page or not canonical. `align`: the alignment the instruction
 * demands; it is rarely missed.
 */
export function operand_address(rng, size, { align = 1, faults = true, low = false } = {}) {
	const base = low || rng.chance(0.4) ? L.WINDOW_LOW : L.WINDOW_HIGH;
	const kind = rng.below(40);
	if (faults && kind === 0) return base + L.WINDOW_SIZE - rng.below(size);
	// (64-byte aligned: not canonical and misaligned at once has no defined priority)
	if (faults && kind === 1 && !low) return 0x800000001000 + rng.below(8) * 64;
	const unit = kind < 4 && align > 1 && faults ? 1 : align > 1 ? align : rng.pick([1, 1, size]);
	if (kind < 6) return base + L.WINDOW_SIZE - Math.ceil(size / unit) * unit;
	if (kind < 10 && align === 1 && size > 1) return base + 0x1000 - rng.int(1, size - 1);
	const at = rng.below(Math.floor((L.WIN_A_SIZE - size) / unit) + 1) * unit;
	return base + L.WIN_A_OFFSET + at;
}
/** Store `value` at a window address (all of it inside a recorded window, or nothing) */
export function poke(record, address, value, size) {
	for (let i = 0; i < size; i++) {
		const at = Record.window(address + i);
		if (at >= 0) record.view.setUint8(at, Number((BigInt.asUintN(128, BigInt(value)) >> BigInt(i * 8)) & 0xffn));
	}
}
export function mxcsr(rng) {
	let value = 0x1f80;
	const kind = rng.below(10);
	if (kind >= 4) value |= rng.below(4) << 13;
	if (kind >= 7) value |= rng.pick([0x8000, 0x40, 0x8040]);
	if (rng.chance(0.2)) value |= rng.below(64);
	if (rng.chance(0.1)) value &= ~(0x80 << rng.below(6));
	return value;
}
