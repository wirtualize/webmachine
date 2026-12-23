// Short dependent sequences: values and lazily computed flags pass from one
// instruction to the next inside one compiled block, conditions consume
// them, and half of the integer sequences loop. An undefined flag is never
// consumed; those still undefined at the end are masked.
import { encode, imm8, imm32 } from "../asm.mjs";
import { base_input, integer, mxcsr, related } from "../values.mjs";
import { FLAG, L } from "../layout.mjs";
import { MAX_TEST_BYTES } from "../batch.mjs";
import { TABLES } from "./vector.mjs";

const { CF, PF, AF, ZF, SF, OF } = FLAG;
const ALL = CF | PF | AF | ZF | SF | OF;
const CONDITION = [OF, OF, CF, CF, ZF, ZF, CF | ZF, CF | ZF, SF, SF, PF, PF, SF | OF, SF | OF, ZF | SF | OF, ZF | SF | OF];

/** One instruction: { bytes, undefined: the flags it leaves undefined, written, reads } */
function step(rng, usable, base) {
	const bits = rng.pick([8, 16, 32, 32, 64, 64]), wide = bits === 8 ? 0 : 1;
	const f = { prefixes: bits === 16 ? [0x66] : [], w: bits === 64 ? 1 : 0, rex: true };
	const reg = rng.pick(usable), memory = rng.chance(0.25);
	const rm = memory ? { base, disp: rng.int(-6, 6) * 8 + (rng.chance(0.2) ? rng.below(8) : 0) } : rng.pick(usable);
	const big = bits === 8 ? { w: 0, prefixes: [], rex: true } : f;
	const imm = () => (bits === 8 ? imm8(rng.u32()) : bits === 16 ? imm32(rng.u32()).slice(0, 2) : imm32(Number(BigInt.asIntN(32, integer(rng)))));
	const kind = rng.below(18);
	if (kind < 6) {
		const op = rng.below(8), logic = [1, 4, 6].includes(op);
		const reads = op === 2 || op === 3 ? CF : 0;
		const bytes = rng.chance(0.3) ? encode({ ...f, op: 0x80 + wide, reg: op, rm, imm: imm() }) : encode({ ...f, op: op * 8 + wide + 2 * rng.below(2), reg, rm });
		return { bytes, reads, written: ALL, undefined: logic ? AF : 0 };
	}
	switch (kind) {
		case 6: return { bytes: encode({ ...f, op: 0x84 + wide, reg, rm }), reads: 0, written: ALL, undefined: AF };
		case 7: return { bytes: encode({ ...f, op: 0xfe + wide, reg: rng.below(2), rm }), reads: 0, written: ALL & ~CF, undefined: 0 };
		case 8: return { bytes: encode({ ...f, op: 0xf6 + wide, reg: 3, rm }), reads: 0, written: ALL, undefined: 0 };
		case 9: case 10: {
			const shift = rng.pick([0, 1, 4, 5, 7]), n = rng.int(1, bits - 1);
			const bytes = encode({ ...f, op: 0xc0 + wide, reg: shift, rm, imm: imm8(n) });
			if (shift < 4) return { bytes, reads: 0, written: CF | OF, undefined: n === 1 ? 0 : OF };
			return { bytes, reads: 0, written: ALL, undefined: AF | (n === 1 ? 0 : OF) };
		}
		case 11: return { bytes: encode({ ...big, map: 1, op: 0xaf, reg, rm }), reads: 0, written: ALL, undefined: SF | ZF | AF | PF };
		case 12: { const cc = rng.below(16); return { bytes: encode({ ...big, map: 1, op: 0x40 + cc, reg, rm }), reads: CONDITION[cc], written: 0, undefined: 0 }; }
		case 13: { const cc = rng.below(16); return { bytes: encode({ rex: true, map: 1, op: 0x90 + cc, reg: 0, rm }), reads: CONDITION[cc], written: 0, undefined: 0 }; }
		case 14: return { bytes: encode({ ...big, map: 1, op: rng.pick([0xb6, 0xb7, 0xbe, 0xbf]), reg, rm }), reads: 0, written: 0, undefined: 0 };
		case 15: return { bytes: encode({ ...big, op: 0x8d, reg, rm: { base: rng.pick(usable), index: rng.pick(usable), scale: rng.below(4), disp: rng.int(-128, 127) } }), reads: 0, written: 0, undefined: 0 };
		case 16: { const cc = rng.below(16); return { branch: cc, bytes: [0x70 + cc, 0], reads: CONDITION[cc], written: 0, undefined: 0 }; }
		default: return { bytes: encode({ ...f, op: 0x88 + wide + 2 * rng.below(2), reg, rm }), reads: 0, written: 0, undefined: 0 };
	}
}
function integer_sequence(rng) {
	const pool = [0, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
	const base = rng.pick(pool);
	const usable = [];
	while (usable.length < 4) { const r = rng.pick(pool); if (r !== base && !usable.includes(r)) usable.push(r); }
	const loop = rng.chance(0.5), limit = MAX_TEST_BYTES - 6;
	const bytes = [], count = rng.int(3, 9);
	// (a loop's first iteration may see the flags its last instructions leave)
	let undef = 0, pending = null;
	const parts = [];
	for (let i = 0; i < count; i++) {
		const s = step(rng, usable, base);
		if (s.reads & undef || bytes.length + s.bytes.length > limit) continue;
		if (s.branch !== undefined && (pending || i > count - 2)) continue;
		if (s.branch !== undefined) { pending = { at: bytes.length + 1, undef }; bytes.push(...s.bytes); parts.push("jcc"); continue; }
		const before = undef;
		undef = (undef & ~s.written) | s.undefined;
		bytes.push(...s.bytes);
		if (pending) {                                                     // the branch skips exactly this instruction
			bytes[pending.at] = s.bytes.length;
			undef |= before;
			pending = null;
		}
	}
	if (pending) bytes[pending.at] = 0;
	if (loop) {
		// dec ecx keeps CF: whatever is undefined there reaches the first instructions again
		bytes.push(0xff, 0xc9, 0x75, -(bytes.length + 4) & 0xff);
		undef = undef & CF;
	}
	return {
		name: loop ? "integer loop" : "integer sequence", bytes, uses_carry_in: loop && undef,
		mask: { flags: undef, regs: [], reasons: ["sequence"] },
		input(record, inputs) {
			base_input(record, inputs);
			record.set_gpr(base, (inputs.chance(0.5) ? L.WINDOW_HIGH : L.WINDOW_LOW) + L.WIN_A_OFFSET + 64 + 8 * inputs.below(15));
			record.set_gpr(1, BigInt(inputs.int(1, 6)));
		},
	};
}
/**
 * One instruction that writes flags and one that reads them, then sometimes
 * one that overwrites them all. v64's page tier has two implementations of
 * flags: a lazy record that a helper evaluates when compiled code is left,
 * which every other group sees, and templates for exactly the flags that a
 * later instruction of the same block needs, which only this shape reaches.
 */
function flag_use(rng) {
	const pool = [0, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
	const base = rng.pick(pool), rest = pool.filter((r) => r !== base);
	const usable = [rng.pick(rest), rng.pick(rest)], target = rng.pick(rest.filter((r) => !usable.includes(r)));
	let producer;
	do producer = step(rng, usable, base); while (!producer.written);
	const readable = (flags) => (flags & producer.undefined) === 0;
	const bytes = [...producer.bytes];
	const kind = rng.below(6), wide = rng.pick([0, 1]), cc = rng.pick(CONDITION.map((flags, i) => (readable(flags) ? i : -1)).filter((i) => i >= 0));
	if (kind === 0) bytes.push(...encode({ rex: true, map: 1, op: 0x90 + cc, reg: 0, rm: target }));
	else if (kind === 1) bytes.push(...encode({ w: wide, map: 1, op: 0x40 + cc, reg: target, rm: usable[0] }));
	else if (kind === 2) { const skipped = encode({ w: 1, op: 0x01, reg: usable[0], rm: target }); bytes.push(0x70 + cc, skipped.length, ...skipped); }
	else if (kind === 3) bytes.push(...encode({ w: wide, op: rng.pick([0x11, 0x19]), reg: usable[1], rm: target }));          // ADC, SBB
	else if (kind === 4) bytes.push(...encode({ w: wide, op: 0xd1, reg: rng.pick([2, 3]), rm: target }));                    // RCL, RCR by 1
	else bytes.push(...encode({ map: 1, op: 0x90 + cc, rm: target, rex: true }), ...encode({ w: 1, op: 0x11, reg: usable[0], rm: target }));
	// (the last instruction that wrote flags decides what is undefined at the end)
	let undef = kind === 3 || kind === 5 ? 0 : kind === 2 ? producer.undefined : kind === 4 ? producer.undefined & ~OF : producer.undefined;
	if (rng.chance(0.5)) { bytes.push(...encode({ w: 1, op: 0x39, reg: usable[0], rm: target })); undef = 0; }
	return {
		name: "flag use", bytes, mask: { flags: undef, regs: [], reasons: ["sequence"] },
		input(record, inputs) {
			base_input(record, inputs);
			record.set_gpr(base, (inputs.chance(0.5) ? L.WINDOW_HIGH : L.WINDOW_LOW) + L.WIN_A_OFFSET + 64 + 8 * inputs.below(15));
			if (inputs.chance(0.5)) record.set_gpr(usable[1], related(inputs, record.gpr(usable[0])));
		},
	};
}
/** SSE or VEX instructions on four registers, every one defined to the last bit */
function vector_sequence(rng) {
	const vex = rng.chance(0.4), registers = Array.from({ length: 4 }, () => rng.below(16));
	const float = rng.chance(0.6);
	const pools = float ? [TABLES.FLOAT, TABLES.FLOAT, TABLES.CONVERT, TABLES.SHUFFLE] : [TABLES.PACKED, TABLES.PACKED, TABLES.SHUFFLE];
	const bytes = [], count = rng.int(2, 7), names = [], features = [];
	for (let i = 0; i < count * 3 && names.length < count; i++) {
		const [name, pp, map, op, , size, o] = rng.pick(rng.pick(pools));
		if (o.estimate || o.gpr || o.mm || o.register || o.memory || o.wide || o.vexonly || o.text || name.startsWith("dpp") || (vex && o.novex)) continue;
		const l = vex && !o.l0 && size === 16 && rng.chance(0.5) ? 1 : 0;
		const imm = o.imm === "cmp" ? imm8(rng.below(vex ? 32 : 8)) : o.imm ? imm8(rng.u32()) : [];
		const spec = { map, op, reg: rng.pick(registers), rm: rng.pick(registers), imm };
		if (vex) spec.vex = { l, pp, v: o.two ? 0 : rng.pick(registers) };
		else spec.prefixes = pp ? [[, 0x66, 0xf3, 0xf2][pp]] : [];
		const code = encode(spec);
		if (bytes.length + code.length > MAX_TEST_BYTES) break;
		bytes.push(...code);
		names.push(name);
		if (vex) features.push(l ? o.f256 || "AVX" : "AVX");
		else if (o.feature) features.push(o.feature);
	}
	return {
		name: `${vex ? "vex" : "sse"} ${float ? "float" : "integer"} sequence`, bytes,
		feature: features.includes("AVX2") ? "AVX2" : features.includes("AVX") ? "AVX" : features[0],
		input(record, inputs) {
			base_input(record, inputs, float ? inputs.pick(["ps", "pd"]) : inputs.pick(["b", "w", "d", "q"]));
			if (float) record.mxcsr = mxcsr(inputs) | 0x1f80;
		},
	};
}

export const GROUPS = {
	"flag-use": (rng) => flag_use(rng),
	"sequence-integer": (rng) => { let s; do s = integer_sequence(rng); while (!s.bytes.length || s.uses_carry_in); return s; },
	"sequence-vector": (rng) => { let s; do s = vector_sequence(rng); while (!s.bytes.length); return s; },
};
