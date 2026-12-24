// A small x86-64 encoder: prefixes, REX or VEX, opcode, ModRM/SIB and
// immediates from explicit fields, so that redundant and unusual forms can be
// generated on purpose.
import { L } from "./layout.mjs";

export const imm8 = (v) => [v & 0xff];
export const imm16 = (v) => [v & 0xff, (v >> 8) & 0xff];
export const imm32 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
export const imm64 = (v) => Array.from({ length: 8 }, (_, i) => Number((BigInt.asUintN(64, BigInt(v)) >> BigInt(i * 8)) & 0xffn));

/**
 * An operand of ModRM.rm: a register number, or a memory operand
 * { base, index, scale (0-3), disp, disp_size (0, 8, 32), rip, segment (0x65), a32 }.
 * `rip` operands give the absolute target in `address`.
 */
function modrm_bytes(reg, rm, ip_after) {
	reg &= 7;
	if (typeof rm === "number") return [0xc0 | (reg << 3) | (rm & 7)];
	if (rm.rip) return [(reg << 3) | 5, ...imm32(rm.address - ip_after)];
	if (rm.base === undefined && rm.index === undefined) return [(reg << 3) | 4, 0x25, ...imm32(rm.disp)];
	const disp = rm.disp | 0;
	let size = rm.disp_size ?? (disp === 0 ? 0 : disp >= -128 && disp <= 127 ? 8 : 32);
	if (rm.base === undefined) {
		return [(reg << 3) | 4, (rm.scale << 6) | ((rm.index & 7) << 3) | 5, ...imm32(disp)];
	}
	if (size === 0 && (rm.base & 7) === 5) size = 8;
	const mod = size === 0 ? 0 : size === 8 ? 0x40 : 0x80;
	const tail = size === 0 ? [] : size === 8 ? imm8(disp) : imm32(disp);
	if (rm.index === undefined && (rm.base & 7) !== 4 && !rm.sib) return [mod | (reg << 3) | (rm.base & 7), ...tail];
	const index = rm.index === undefined ? 4 : rm.index & 7;
	return [mod | (reg << 3) | 4, ((rm.scale || 0) << 6) | (index << 3) | (rm.base & 7), ...tail];
}

/**
 * Encode one instruction.
 * prefixes: legacy bytes in order; w: REX.W/VEX.W; rex: force a REX prefix;
 * map: 0 one-byte, 1 0F, 2 0F38, 3 0F3A; reg, rm: ModRM (rm undefined: none);
 * vex: { l, pp, v } for a VEX encoding (`vex3` forces the three-byte form).
 */
export function encode({ at = 0, prefixes = [], w = 0, rex = false, map = 0, op, reg = 0, rm, imm = [], vex, low }) {
	const memory = rm !== undefined && typeof rm === "object";
	const r = reg >> 3;
	const x = memory && rm.index !== undefined ? rm.index >> 3 : 0;
	const b = memory ? (rm.base ?? 0) >> 3 : rm !== undefined ? rm >> 3 : (low ?? 0) >> 3;
	const out = [];
	if (memory && rm.segment) out.push(rm.segment);
	if (memory && rm.a32) out.push(0x67);
	out.push(...prefixes);
	if (vex) {
		const v = (~(vex.v ?? 0) & 15) << 3;
		if (!x && !b && !w && map === 1 && !vex.vex3) out.push(0xc5, (r ? 0 : 0x80) | v | (vex.l ? 4 : 0) | vex.pp);
		else out.push(0xc4, (r ? 0 : 0x80) | (x ? 0 : 0x40) | (b ? 0 : 0x20) | map, (w ? 0x80 : 0) | v | (vex.l ? 4 : 0) | vex.pp);
	} else {
		if (w || r || x || b || rex) out.push(0x40 | (w ? 8 : 0) | (r << 2) | (x << 1) | b);
		if (map) out.push(0x0f);
		if (map === 2) out.push(0x38);
		if (map === 3) out.push(0x3a);
	}
	out.push(low === undefined ? op : op | (low & 7));
	if (rm !== undefined) {
		const length = memory && rm.rip ? 5 : 0;
		out.push(...modrm_bytes(reg, rm, at + out.length + length + imm.length));
	}
	out.push(...imm);
	return out;
}

/**
 * A random memory operand and the function that makes it address `ea(record,
 * pass)`: { rm, place(record, address) }. `avoid`: registers that are not to
 * be used, because the test gives them another meaning.
 */
export function memory_operand(rng, { avoid = [], fixed }) {
	const usable = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].filter((r) => !avoid.includes(r));
	const kind = rng.below(20);
	const low_of = (address) => address - (address >= L.WINDOW_HIGH ? L.WINDOW_HIGH - L.WINDOW_LOW : 0);
	if (kind === 0) return { rm: { rip: true, address: low_of(fixed) }, fixed: low_of(fixed) };
	if (kind === 1) return { rm: { disp: low_of(fixed) }, fixed: low_of(fixed) };
	const disp_kind = rng.below(4);
	const disp = disp_kind === 0 ? 0 : disp_kind === 1 ? rng.int(-128, 127) : disp_kind === 2 ? (rng.u32() | 0) : rng.int(-4096, 4096);
	const base = rng.pick(usable);
	const rm = { base, disp };
	if (disp_kind === 2) rm.disp_size = 32;
	if (rng.chance(0.05)) rm.sib = true;
	if (rng.chance(0.4)) {
		const index = rng.pick(usable.filter((r) => r !== 4 && r !== base));
		if (index !== undefined) { rm.index = index; rm.scale = rng.below(4); }
	}
	const segment = rng.chance(0.08);
	if (segment) rm.segment = 0x65;
	const a32 = !segment && rng.chance(0.08);
	if (a32) rm.a32 = true;
	return {
		rm,
		place(record, address, inputs) {
			let target = BigInt(a32 ? low_of(address) : address) - BigInt(disp);
			if (segment) target -= BigInt(L.WINDOW_HIGH);
			if (rm.index !== undefined) {
				const value = inputs.pick([0n, 1n, 8n, BigInt(inputs.below(4096)), BigInt.asIntN(64, inputs.u64() >> 8n), -BigInt(inputs.below(4096))]);
				record.set_gpr(rm.index, value);
				target -= value << BigInt(rm.scale);
			}
			// (the upper half of a 32-bit address computation is ignored)
			record.set_gpr(base, a32 ? BigInt.asUintN(32, target) | (inputs.u64() << 32n) : target);
			return a32 ? low_of(address) : address;
		},
	};
}
