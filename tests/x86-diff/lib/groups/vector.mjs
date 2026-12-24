// SSE to SSE4.2, MMX, AVX, AVX2, FMA and F16C from one opcode table.
import { encode, imm8 } from "../asm.mjs";
import * as M from "../masks.mjs";
import { mxcsr, operand_address, poke, fill_lanes, float32, float64 } from "../values.mjs";
import { modrm_test, plain } from "./integer.mjs";
import { Record } from "../batch.mjs";
import { L } from "../layout.mjs";

// A row: [name, pp, map, opcode, lane type, memory bytes, options]
// pp: 0 none, 1 66, 2 F3, 3 F2.
// options: imm (true, or the immediates to choose from); feature;
//   nds: the VEX form has three operands (default), `two`: it has two;
//   novex, vexonly; l0: VEX.128 only; f256: the feature of the 256-bit form
//   (AVX for floats, AVX2 for integers); mmx: the form without a prefix is
//   an MMX one; load/store: memory only, store: ModRM.reg is the source;
//   gpr: ModRM.rm (or .reg with `gpr_reg`) is a general register;
//   unaligned: no alignment check; half: the memory operand of a 256-bit
//   form doubles as well (default) or stays (`same`).
const FLOAT = [];
for (const [op, name] of [[0x51, "sqrt"], [0x58, "add"], [0x59, "mul"], [0x5c, "sub"], [0x5d, "min"], [0x5e, "div"], [0x5f, "max"]]) {
	const two = op === 0x51;
	FLOAT.push([name + "ps", 0, 1, op, "ps", 16, { two }], [name + "pd", 1, 1, op, "pd", 16, { two }], [name + "ss", 2, 1, op, "ps", 4, {}], [name + "sd", 3, 1, op, "pd", 8, {}]);
}
FLOAT.push(
	["cmpps", 0, 1, 0xc2, "ps", 16, { imm: "cmp" }], ["cmppd", 1, 1, 0xc2, "pd", 16, { imm: "cmp" }], ["cmpss", 2, 1, 0xc2, "ps", 4, { imm: "cmp" }], ["cmpsd", 3, 1, 0xc2, "pd", 8, { imm: "cmp" }],
	["ucomiss", 0, 1, 0x2e, "ps", 4, { two: 1, l0: 1 }], ["ucomisd", 1, 1, 0x2e, "pd", 8, { two: 1, l0: 1 }], ["comiss", 0, 1, 0x2f, "ps", 4, { two: 1, l0: 1 }], ["comisd", 1, 1, 0x2f, "pd", 8, { two: 1, l0: 1 }],
	["haddpd", 1, 1, 0x7c, "pd", 16, {}], ["haddps", 3, 1, 0x7c, "ps", 16, {}], ["hsubpd", 1, 1, 0x7d, "pd", 16, {}], ["hsubps", 3, 1, 0x7d, "ps", 16, {}],
	["addsubpd", 1, 1, 0xd0, "pd", 16, {}], ["addsubps", 3, 1, 0xd0, "ps", 16, {}],
	["roundps", 1, 3, 0x08, "ps", 16, { two: 1, imm: true, feature: "SSE4.1" }], ["roundpd", 1, 3, 0x09, "pd", 16, { two: 1, imm: true, feature: "SSE4.1" }],
	["roundss", 1, 3, 0x0a, "ps", 4, { imm: true, feature: "SSE4.1" }], ["roundsd", 1, 3, 0x0b, "pd", 8, { imm: true, feature: "SSE4.1" }],
	["dpps", 1, 3, 0x40, "ps", 16, { imm: true, feature: "SSE4.1" }], ["dppd", 1, 3, 0x41, "pd", 16, { imm: true, feature: "SSE4.1", l0: 1 }],
	["rcpps", 0, 1, 0x53, "ps", 16, { two: 1, estimate: "rcp" }], ["rcpss", 2, 1, 0x53, "ps", 4, { estimate: "rcp" }],
	["rsqrtps", 0, 1, 0x52, "ps", 16, { two: 1, estimate: "rsqrt" }], ["rsqrtss", 2, 1, 0x52, "ps", 4, { estimate: "rsqrt" }],
);
const CONVERT = [
	["cvtps2pd", 0, 1, 0x5a, "ps", 8, { two: 1, unaligned: 1 }], ["cvtpd2ps", 1, 1, 0x5a, "pd", 16, { two: 1 }], ["cvtss2sd", 2, 1, 0x5a, "ps", 4, {}], ["cvtsd2ss", 3, 1, 0x5a, "pd", 8, {}],
	["cvtdq2ps", 0, 1, 0x5b, "d", 16, { two: 1 }], ["cvtps2dq", 1, 1, 0x5b, "ps", 16, { two: 1 }], ["cvttps2dq", 2, 1, 0x5b, "ps", 16, { two: 1 }],
	["cvttpd2dq", 1, 1, 0xe6, "pd", 16, { two: 1 }], ["cvtdq2pd", 2, 1, 0xe6, "d", 8, { two: 1, unaligned: 1 }], ["cvtpd2dq", 3, 1, 0xe6, "pd", 16, { two: 1 }],
	["cvtsi2ss", 2, 1, 0x2a, "q", 4, { gpr: 1, wide: 1, l0: 1 }], ["cvtsi2sd", 3, 1, 0x2a, "q", 4, { gpr: 1, wide: 1, l0: 1 }],
	["cvttss2si", 2, 1, 0x2c, "ps", 4, { two: 1, wide: 1, scalar_source: 1, l0: 1 }], ["cvttsd2si", 3, 1, 0x2c, "pd", 8, { two: 1, wide: 1, l0: 1 }],
	["cvtss2si", 2, 1, 0x2d, "ps", 4, { two: 1, wide: 1, l0: 1 }], ["cvtsd2si", 3, 1, 0x2d, "pd", 8, { two: 1, wide: 1, l0: 1 }],
	["vcvtph2ps", 1, 2, 0x13, "ph", 8, { two: 1, vexonly: 1, feature: "F16C", f256: "F16C", unaligned: 1 }], ["vcvtps2ph", 1, 3, 0x1d, "ps", 8, { two: 1, vexonly: 1, feature: "F16C", f256: "F16C", imm: true, unaligned: 1 }],
	["cvtpi2ps", 0, 1, 0x2a, "d", 8, { novex: 1, unaligned: 1, mm: 1 }], ["cvtpi2pd", 1, 1, 0x2a, "d", 8, { novex: 1, unaligned: 1, mm: 1 }],
	["cvttps2pi", 0, 1, 0x2c, "ps", 8, { novex: 1, unaligned: 1, mm: 1 }], ["cvttpd2pi", 1, 1, 0x2c, "pd", 16, { novex: 1, mm: 1 }],
	["cvtps2pi", 0, 1, 0x2d, "ps", 8, { novex: 1, unaligned: 1, mm: 1 }], ["cvtpd2pi", 1, 1, 0x2d, "pd", 16, { novex: 1, mm: 1 }],
];
const PACKED = [], I2 = { f256: "AVX2" };
const row = (name, map, op, type, options = {}) => PACKED.push([name, 1, map, op, type, 16, { ...I2, ...options }]);
for (const [op, name, type] of [
	[0x60, "punpcklbw", "b"], [0x61, "punpcklwd", "w"], [0x62, "punpckldq", "d"], [0x63, "packsswb", "w"], [0x64, "pcmpgtb", "b"], [0x65, "pcmpgtw", "w"], [0x66, "pcmpgtd", "d"], [0x67, "packuswb", "w"],
	[0x68, "punpckhbw", "b"], [0x69, "punpckhwd", "w"], [0x6a, "punpckhdq", "d"], [0x6b, "packssdw", "d"], [0x74, "pcmpeqb", "b"], [0x75, "pcmpeqw", "w"], [0x76, "pcmpeqd", "d"],
	[0xd1, "psrlw", "s"], [0xd2, "psrld", "s"], [0xd3, "psrlq", "s"], [0xd4, "paddq", "q"], [0xd5, "pmullw", "w"], [0xd8, "psubusb", "b"], [0xd9, "psubusw", "w"], [0xda, "pminub", "b"], [0xdb, "pand", "q"],
	[0xdc, "paddusb", "b"], [0xdd, "paddusw", "w"], [0xde, "pmaxub", "b"], [0xdf, "pandn", "q"], [0xe0, "pavgb", "b"], [0xe1, "psraw", "s"], [0xe2, "psrad", "s"], [0xe3, "pavgw", "w"], [0xe4, "pmulhuw", "w"], [0xe5, "pmulhw", "w"],
	[0xe8, "psubsb", "b"], [0xe9, "psubsw", "w"], [0xea, "pminsw", "w"], [0xeb, "por", "q"], [0xec, "paddsb", "b"], [0xed, "paddsw", "w"], [0xee, "pmaxsw", "w"], [0xef, "pxor", "q"],
	[0xf1, "psllw", "s"], [0xf2, "pslld", "s"], [0xf3, "psllq", "s"], [0xf4, "pmuludq", "d"], [0xf5, "pmaddwd", "w"], [0xf6, "psadbw", "b"], [0xf8, "psubb", "b"], [0xf9, "psubw", "w"], [0xfa, "psubd", "d"], [0xfb, "psubq", "q"],
	[0xfc, "paddb", "b"], [0xfd, "paddw", "w"], [0xfe, "paddd", "d"],
]) row(name, 1, op, type, { mmx: 1, ...(type === "s" ? { same: 1 } : {}) });
row("punpcklqdq", 1, 0x6c, "q"); row("punpckhqdq", 1, 0x6d, "q");
for (const [op, name, type] of [[0, "pshufb", "b"], [1, "phaddw", "w"], [2, "phaddd", "d"], [3, "phaddsw", "w"], [4, "pmaddubsw", "b"], [5, "phsubw", "w"], [6, "phsubd", "d"], [7, "phsubsw", "w"], [8, "psignb", "b"], [9, "psignw", "w"], [10, "psignd", "d"], [11, "pmulhrsw", "w"]]) {
	row(name, 2, op, type, { mmx: 1, feature: "SSSE3" });
}
for (const [op, name, type] of [[0x1c, "pabsb", "b"], [0x1d, "pabsw", "w"], [0x1e, "pabsd", "d"]]) row(name, 2, op, type, { mmx: 1, two: 1, feature: "SSSE3" });
PACKED.push(["palignr", 1, 3, 0x0f, "b", 16, { ...I2, mmx: 1, imm: true, feature: "SSSE3" }]);
for (const [op, name, bytes] of [[0x20, "bw", 8], [0x21, "bd", 4], [0x22, "bq", 2], [0x23, "wd", 8], [0x24, "wq", 4], [0x25, "dq", 8]]) {
	for (const sign of [0, 1]) PACKED.push([(sign ? "pmovsx" : "pmovzx") + name, 1, 2, op + (sign ? 0 : 0x10), "b", bytes, { ...I2, two: 1, unaligned: 1, feature: "SSE4.1" }]);
}
for (const [op, name, type] of [[0x28, "pmuldq", "d"], [0x29, "pcmpeqq", "q"], [0x2b, "packusdw", "d"], [0x38, "pminsb", "b"], [0x39, "pminsd", "d"], [0x3a, "pminuw", "w"], [0x3b, "pminud", "d"], [0x3c, "pmaxsb", "b"], [0x3d, "pmaxsd", "d"], [0x3e, "pmaxuw", "w"], [0x3f, "pmaxud", "d"], [0x40, "pmulld", "d"]]) {
	row(name, 2, op, type, { feature: "SSE4.1" });
}
row("pcmpgtq", 2, 0x37, "q", { feature: "SSE4.2" });
PACKED.push(
	["phminposuw", 1, 2, 0x41, "w", 16, { two: 1, l0: 1, feature: "SSE4.1" }], ["ptest", 1, 2, 0x17, "q", 16, { two: 1, feature: "SSE4.1", equal: 1 }],
	["mpsadbw", 1, 3, 0x42, "b", 16, { ...I2, imm: true, feature: "SSE4.1" }], ["pblendw", 1, 3, 0x0e, "w", 16, { ...I2, imm: true, feature: "SSE4.1" }],
	["pcmpestrm", 1, 3, 0x60, "b", 16, { two: 1, l0: 1, imm: true, feature: "SSE4.2", text: 1, unaligned: 1 }], ["pcmpestri", 1, 3, 0x61, "b", 16, { two: 1, l0: 1, imm: true, feature: "SSE4.2", text: 1, unaligned: 1 }],
	["pcmpistrm", 1, 3, 0x62, "b", 16, { two: 1, l0: 1, imm: true, feature: "SSE4.2", text: 1, unaligned: 1 }], ["pcmpistri", 1, 3, 0x63, "b", 16, { two: 1, l0: 1, imm: true, feature: "SSE4.2", text: 1, unaligned: 1 }],
);
const SHUFFLE = [
	["pshufd", 1, 1, 0x70, "d", 16, { ...I2, two: 1, imm: true }], ["pshufhw", 2, 1, 0x70, "w", 16, { ...I2, two: 1, imm: true }], ["pshuflw", 3, 1, 0x70, "w", 16, { ...I2, two: 1, imm: true }], ["pshufw", 0, 1, 0x70, "w", 8, { novex: 1, two: 1, imm: true, mm: 1, unaligned: 1 }],
	["shufps", 0, 1, 0xc6, "d", 16, { imm: true }], ["shufpd", 1, 1, 0xc6, "q", 16, { imm: true }],
	["unpcklps", 0, 1, 0x14, "d", 16, {}], ["unpcklpd", 1, 1, 0x14, "q", 16, {}], ["unpckhps", 0, 1, 0x15, "d", 16, {}], ["unpckhpd", 1, 1, 0x15, "q", 16, {}],
	["andps", 0, 1, 0x54, "q", 16, {}], ["andpd", 1, 1, 0x54, "q", 16, {}], ["andnps", 0, 1, 0x55, "q", 16, {}], ["andnpd", 1, 1, 0x55, "q", 16, {}], ["orps", 0, 1, 0x56, "q", 16, {}], ["orpd", 1, 1, 0x56, "q", 16, {}], ["xorps", 0, 1, 0x57, "q", 16, {}], ["xorpd", 1, 1, 0x57, "q", 16, {}],
	["blendps", 1, 3, 0x0c, "d", 16, { imm: true, feature: "SSE4.1" }], ["blendpd", 1, 3, 0x0d, "q", 16, { imm: true, feature: "SSE4.1" }], ["insertps", 1, 3, 0x21, "d", 4, { imm: true, l0: 1, feature: "SSE4.1" }],
	["pblendvb", 1, 2, 0x10, "b", 16, { novex: 1, feature: "SSE4.1" }], ["blendvps", 1, 2, 0x14, "d", 16, { novex: 1, feature: "SSE4.1" }], ["blendvpd", 1, 2, 0x15, "q", 16, { novex: 1, feature: "SSE4.1" }],
	["movsldup", 2, 1, 0x12, "d", 16, { two: 1 }], ["movshdup", 2, 1, 0x16, "d", 16, { two: 1 }], ["movddup", 3, 1, 0x12, "q", 8, { two: 1, unaligned: 1, dup: 1 }],
];
const MOVE = [
	["movups", 0, 1, 0x10, "q", 16, { two: 1, unaligned: 1 }], ["movups", 0, 1, 0x11, "q", 16, { two: 1, unaligned: 1 }], ["movupd", 1, 1, 0x10, "q", 16, { two: 1, unaligned: 1 }], ["movupd", 1, 1, 0x11, "q", 16, { two: 1, unaligned: 1 }],
	["movaps", 0, 1, 0x28, "q", 16, { two: 1, strict: 1 }], ["movaps", 0, 1, 0x29, "q", 16, { two: 1, strict: 1 }], ["movapd", 1, 1, 0x28, "q", 16, { two: 1, strict: 1 }], ["movapd", 1, 1, 0x29, "q", 16, { two: 1, strict: 1 }],
	["movdqa", 1, 1, 0x6f, "q", 16, { two: 1, strict: 1 }], ["movdqa", 1, 1, 0x7f, "q", 16, { two: 1, strict: 1 }], ["movdqu", 2, 1, 0x6f, "q", 16, { two: 1, unaligned: 1 }], ["movdqu", 2, 1, 0x7f, "q", 16, { two: 1, unaligned: 1 }],
	["movss", 2, 1, 0x10, "d", 4, { register_nds: 1 }], ["movss", 2, 1, 0x11, "d", 4, { register_nds: 1 }], ["movsd", 3, 1, 0x10, "q", 8, { register_nds: 1 }], ["movsd", 3, 1, 0x11, "q", 8, { register_nds: 1 }],
	["movlps/movhlps", 0, 1, 0x12, "q", 8, { l0: 1 }], ["movlpd", 1, 1, 0x12, "q", 8, { l0: 1, memory: 1 }], ["movlps", 0, 1, 0x13, "q", 8, { l0: 1, two: 1, memory: 1 }], ["movlpd", 1, 1, 0x13, "q", 8, { l0: 1, two: 1, memory: 1 }],
	["movhps/movlhps", 0, 1, 0x16, "q", 8, { l0: 1 }], ["movhpd", 1, 1, 0x16, "q", 8, { l0: 1, memory: 1 }], ["movhps", 0, 1, 0x17, "q", 8, { l0: 1, two: 1, memory: 1 }], ["movhpd", 1, 1, 0x17, "q", 8, { l0: 1, two: 1, memory: 1 }],
	["movd/q", 1, 1, 0x6e, "q", 4, { two: 1, l0: 1, gpr: 1, wide: 1 }], ["movd/q", 1, 1, 0x7e, "q", 4, { two: 1, l0: 1, gpr: 1, wide: 1 }], ["movq", 2, 1, 0x7e, "q", 8, { two: 1, l0: 1 }], ["movq", 1, 1, 0xd6, "q", 8, { two: 1, l0: 1 }],
	["movntps", 0, 1, 0x2b, "q", 16, { two: 1, strict: 1, memory: 1 }], ["movntpd", 1, 1, 0x2b, "q", 16, { two: 1, strict: 1, memory: 1 }], ["movntdq", 1, 1, 0xe7, "q", 16, { two: 1, strict: 1, memory: 1 }], ["movntdqa", 1, 2, 0x2a, "q", 16, { two: 1, strict: 1, memory: 1, feature: "SSE4.1", ...I2 }],
	["lddqu", 3, 1, 0xf0, "q", 16, { two: 1, unaligned: 1, memory: 1 }],
	["movmskps", 0, 1, 0x50, "d", 16, { two: 1, register: 1 }], ["movmskpd", 1, 1, 0x50, "q", 16, { two: 1, register: 1 }], ["pmovmskb", 1, 1, 0xd7, "b", 16, { two: 1, register: 1, mmx: 1, ...I2 }],
	["pinsrw", 1, 1, 0xc4, "w", 2, { imm: true, l0: 1, gpr: 1, mmx: 1 }], ["pextrw", 1, 1, 0xc5, "w", 16, { two: 1, imm: true, l0: 1, register: 1, mmx: 1 }],
	["pinsrb", 1, 3, 0x20, "b", 1, { imm: true, l0: 1, gpr: 1, feature: "SSE4.1" }], ["pinsrd/q", 1, 3, 0x22, "q", 4, { imm: true, l0: 1, gpr: 1, wide: 1, feature: "SSE4.1" }],
	["pextrb", 1, 3, 0x14, "b", 1, { two: 1, imm: true, l0: 1, gpr: 1, feature: "SSE4.1" }], ["pextrw", 1, 3, 0x15, "w", 2, { two: 1, imm: true, l0: 1, gpr: 1, feature: "SSE4.1" }], ["pextrd/q", 1, 3, 0x16, "q", 4, { two: 1, imm: true, l0: 1, gpr: 1, wide: 1, feature: "SSE4.1" }], ["extractps", 1, 3, 0x17, "d", 4, { two: 1, imm: true, l0: 1, gpr: 1, feature: "SSE4.1" }],
	["movd/q mm", 0, 1, 0x6e, "q", 4, { novex: 1, gpr: 1, wide: 1, mm: 1 }], ["movd/q mm", 0, 1, 0x7e, "q", 4, { novex: 1, gpr: 1, wide: 1, mm: 1 }], ["movq mm", 0, 1, 0x6f, "q", 8, { novex: 1, mm: 1 }], ["movq mm", 0, 1, 0x7f, "q", 8, { novex: 1, mm: 1 }],
	["movntq", 0, 1, 0xe7, "q", 8, { novex: 1, mm: 1, memory: 1 }], ["movq2dq", 2, 1, 0xd6, "q", 8, { novex: 1, mm: 1, register: 1 }], ["movdq2q", 3, 1, 0xd6, "q", 8, { novex: 1, mm: 1, register: 1 }],
];
const A2 = { vexonly: 1, feature: "AVX2", f256: "AVX2", unaligned: 1 }, A1 = { vexonly: 1, feature: "AVX", f256: "AVX", unaligned: 1 };
const AVX_ONLY = [
	["vbroadcastss", 1, 2, 0x18, "d", 4, { ...A1, two: 1, same: 1, memory: 1 }], ["vbroadcastsd", 1, 2, 0x19, "q", 8, { ...A1, two: 1, same: 1, memory: 1, l1: 1 }], ["vbroadcastf128", 1, 2, 0x1a, "q", 16, { ...A1, two: 1, same: 1, memory: 1, l1: 1 }],
	["vbroadcastss r", 1, 2, 0x18, "d", 4, { ...A2, two: 1, same: 1, register: 1 }], ["vbroadcastsd r", 1, 2, 0x19, "q", 8, { ...A2, two: 1, same: 1, register: 1, l1: 1 }], ["vbroadcasti128", 1, 2, 0x5a, "q", 16, { ...A2, two: 1, same: 1, memory: 1, l1: 1 }],
	["vpbroadcastd", 1, 2, 0x58, "d", 4, { ...A2, two: 1, same: 1 }], ["vpbroadcastq", 1, 2, 0x59, "q", 8, { ...A2, two: 1, same: 1 }], ["vpbroadcastb", 1, 2, 0x78, "b", 1, { ...A2, two: 1, same: 1 }], ["vpbroadcastw", 1, 2, 0x79, "w", 2, { ...A2, two: 1, same: 1 }],
	["vperm2f128", 1, 3, 0x06, "q", 16, { ...A1, imm: true, l1: 1 }], ["vperm2i128", 1, 3, 0x46, "q", 16, { ...A2, imm: true, l1: 1 }],
	["vinsertf128", 1, 3, 0x18, "q", 16, { ...A1, imm: true, l1: 1, same: 1 }], ["vextractf128", 1, 3, 0x19, "q", 16, { ...A1, imm: true, l1: 1, same: 1, two: 1 }], ["vinserti128", 1, 3, 0x38, "q", 16, { ...A2, imm: true, l1: 1, same: 1 }], ["vextracti128", 1, 3, 0x39, "q", 16, { ...A2, imm: true, l1: 1, same: 1, two: 1 }],
	["vpermilps", 1, 2, 0x0c, "d", 16, { ...A1 }], ["vpermilpd", 1, 2, 0x0d, "q", 16, { ...A1 }], ["vpermilps i", 1, 3, 0x04, "d", 16, { ...A1, two: 1, imm: true }], ["vpermilpd i", 1, 3, 0x05, "q", 16, { ...A1, two: 1, imm: true }],
	["vpermps", 1, 2, 0x16, "d", 16, { ...A2, l1: 1 }], ["vpermd", 1, 2, 0x36, "d", 16, { ...A2, l1: 1 }], ["vpermq", 1, 3, 0x00, "q", 16, { ...A2, two: 1, imm: true, l1: 1, w: 1 }], ["vpermpd", 1, 3, 0x01, "q", 16, { ...A2, two: 1, imm: true, l1: 1, w: 1 }],
	["vpsrlvd", 1, 2, 0x45, "s", 16, { ...A2 }], ["vpsrlvq", 1, 2, 0x45, "s", 16, { ...A2, w: 1 }], ["vpsravd", 1, 2, 0x46, "s", 16, { ...A2 }], ["vpsllvd", 1, 2, 0x47, "s", 16, { ...A2 }], ["vpsllvq", 1, 2, 0x47, "s", 16, { ...A2, w: 1 }],
	["vpblendd", 1, 3, 0x02, "d", 16, { ...A2, imm: true }], ["vtestps", 1, 2, 0x0e, "d", 16, { ...A1, two: 1, equal: 1 }], ["vtestpd", 1, 2, 0x0f, "q", 16, { ...A1, two: 1, equal: 1 }],
	["vblendvps", 1, 3, 0x4a, "d", 16, { ...A1, is4: 1 }], ["vblendvpd", 1, 3, 0x4b, "q", 16, { ...A1, is4: 1 }], ["vpblendvb", 1, 3, 0x4c, "b", 16, { ...A1, f256: "AVX2", is4: 1 }],
	["vmaskmovps", 1, 2, 0x2c, "d", 16, { ...A1, memory: 1 }], ["vmaskmovpd", 1, 2, 0x2d, "q", 16, { ...A1, memory: 1 }], ["vmaskmovps s", 1, 2, 0x2e, "d", 16, { ...A1, memory: 1 }], ["vmaskmovpd s", 1, 2, 0x2f, "q", 16, { ...A1, memory: 1 }],
	["vpmaskmovd", 1, 2, 0x8c, "d", 16, { ...A2, memory: 1 }], ["vpmaskmovq", 1, 2, 0x8c, "q", 16, { ...A2, memory: 1, w: 1 }], ["vpmaskmovd s", 1, 2, 0x8e, "d", 16, { ...A2, memory: 1 }], ["vpmaskmovq s", 1, 2, 0x8e, "q", 16, { ...A2, memory: 1, w: 1 }],
];
const FMA = [];
for (const [base, order] of [[0x90, "132"], [0xa0, "213"], [0xb0, "231"]]) {
	for (const [low, name] of [[6, "fmaddsub"], [7, "fmsubadd"], [8, "fmadd"], [10, "fmsub"], [12, "fnmadd"], [14, "fnmsub"]]) {
		for (const w of [0, 1]) {
			const type = w ? "pd" : "ps";
			FMA.push([`v${name}${order}p${type[1]}`, 1, 2, base + low, type, 16, { vexonly: 1, feature: "FMA", f256: "FMA", w, unaligned: 1, fma: 1 }]);
			if (low >= 8) FMA.push([`v${name}${order}s${type[1]}`, 1, 2, base + low + 1, type, w ? 8 : 4, { vexonly: 1, feature: "FMA", w, unaligned: 1, fma: 1 }]);
		}
	}
}

const PREFIX = [null, 0x66, 0xf3, 0xf2];
const scalar = (bytes) => bytes < 16;

function vector_test(rng, at, table, { vex = false, mmx = false } = {}) {
	let entry;
	do entry = rng.pick(table);
	while (vex ? entry[6].novex : mmx ? !entry[6].mmx : entry[6].vexonly);
	const [name, pp, map, op, type, bytes, o] = entry;
	const reg = rng.below(16), v = rng.below(16);
	let w = o.w ?? (o.wide ? rng.below(2) : 0);
	const wide_l = vex && !o.l0 && (o.l1 || ((!scalar(bytes) || o.unaligned) && rng.chance(0.5))) ? 1 : 0;
	const fma_scalar = o.fma && scalar(bytes);
	const l = fma_scalar ? 0 : wide_l;
	let size = o.wide && bytes === 4 && o.gpr && w ? 8 : bytes;
	if (l && !o.same) size *= name === "movddup" ? 4 : 2;
	if (mmx && size === 16) size = 8;
	const feature = vex ? (l ? o.f256 || (o.vexonly ? o.feature : "AVX") : o.vexonly ? o.feature : "AVX") : o.feature;
	const memory = o.register ? 0 : o.memory ? 1 : 0.4;
	const aligned = o.strict || (!vex && !mmx && !o.unaligned && size === 16) ? size : 1;
	let imm = [];
	if (o.imm === "cmp") imm = imm8(rng.chance(0.9) ? rng.below(vex ? 32 : 8) : rng.u32());
	else if (o.imm) imm = imm8(rng.u32());
	if (o.is4) imm = imm8((rng.below(16) << 4) | (rng.chance(0.2) ? rng.below(16) : 0));

	const spec = { map, op, reg, imm, w };
	if (vex) {
		// a form with two operands needs VEX.vvvv = 1111b (v = 0 here): now and
		// then it is not, which is #UD
		spec.vex = { l, pp, v: o.two && !rng.chance(0.03) ? 0 : v, vex3: rng.chance(0.2) };
	} else {
		spec.prefixes = PREFIX[pp] && !mmx ? [PREFIX[pp]] : [];
		if (!o.wide && rng.chance(0.05)) spec.rex = true;
	}
	const float = type === "ps" || type === "pd" || type === "ph" || name.startsWith("cvt");
	const fill = type === "s" ? "q" : type;
	const test = modrm_test(rng, at, (vex ? (name.startsWith("v") ? "" : "v") : "") + name + (vex ? (l ? ".256" : ".128") : ""), size * 8, spec, {
		memory: memory === 1 ? 1 : memory, need_memory: memory === 1, align: aligned, type: fill,
		setup(record, inputs, address, rm) {
			if (float) record.mxcsr = mxcsr(inputs);
			const source_at = typeof rm === "number" ? null : address;
			const lanes = l ? 32 : 16;
			const first = vex && !o.two ? v : reg;
			if (mmx || o.mm) mmx_state(record, inputs, fill);
			if (type === "s" && inputs.chance(0.8)) {
				// shift counts around the lane size; a high half that is not zero shifts everything out
				const variable = name.includes("v") && name.startsWith("vps");
				const count = () => BigInt(inputs.below(70)) | (inputs.chance(0.1) ? 1n << BigInt(inputs.int(8, 63)) : 0n);
				const put = (i, value) => { if (source_at === null) write_lane(record, rm, i, value, mmx); else if (source_at < 0x800000000000) poke(record, source_at + i * 8, value, 8); };
				put(0, variable && !w ? count() | (count() << 32n) : count());
				if (variable) for (let i = 1; i < lanes / 8; i++) put(i, w ? count() : count() | (count() << 32n));
			}
			if (o.text) {                                            // strings that share characters and end early
				for (const r of [reg, typeof rm === "number" ? rm : 16]) {
					for (let i = 0; i < 16; i++) {
						const c = inputs.chance(0.12) ? 0 : 0x61 + inputs.below(4);
						if (r < 16) record.view.setUint8(Record.xmm(r) + i, c); else if (source_at < 0x800000000000) poke(record, source_at + i, BigInt(c), 1);
					}
				}
				if (inputs.chance(0.8)) for (const r of [0, 2]) if (typeof rm === "number" || (rm.base !== r && rm.index !== r)) record.set_gpr(r, BigInt(inputs.int(-18, 18)));
			}
			if ((o.equal || (float && !name.startsWith("cvt"))) && inputs.chance(0.25)) relate(record, inputs, first, rm, source_at, lanes, type);
			if (o.fma && inputs.chance(0.5)) fma_inputs(record, inputs, reg, v, rm, source_at, op, w);
		},
		mask: o.estimate ? (record, rm) => ({
			...M.NONE, reasons: ["rcp-approx"],
			estimate: {
				kind: o.estimate, reg, lanes: bytes === 4 ? 1 : l ? 8 : 4,
				source: (input, lane) => {
					if (typeof rm === "number") return input.view.getUint32((lane < 4 ? Record.xmm(rm) : Record.ymm_high(rm) - 16) + lane * 4, true);
					return estimate_memory(input, rm, lane);
				},
			},
		}) : name.startsWith("dpp") ? { ...M.NONE, nan: { reg, double: name === "dppd" }, reasons: ["dp-nan"] }
			: mmx || o.mm ? { ...M.NONE, on_fault: M.MMX_FAULT, reasons: ["mmx-fault"] } : M.NONE,
	});
	return { ...test, feature, vex };
}
/** The 32-bit lane of a memory operand, computed as the processor does */
function estimate_memory(input, rm, lane) {
	let address = rm.rip ? BigInt(rm.address) : BigInt(rm.disp) + (rm.base === undefined ? 0n : input.gpr(rm.base)) + (rm.index === undefined ? 0n : input.gpr(rm.index) << BigInt(rm.scale));
	if (rm.segment) address += BigInt(L.WINDOW_HIGH);
	address = BigInt.asUintN(rm.a32 ? 32 : 64, address) + BigInt(lane * 4);
	let value = 0;
	for (let i = 0; i < 4; i++) {
		const at = Record.window(Number(address) + i);
		if (at < 0) return 0x7fc00000;
		value |= input.view.getUint8(at) << (i * 8);
	}
	return value >>> 0;
}
function write_lane(record, register, i, value, mmx) {
	const at = mmx ? Record.st(register & 7) : i < 2 ? Record.xmm(register) + i * 8 : Record.ymm_high(register) + (i - 2) * 8;
	record.view.setBigUint64(at, BigInt.asUintN(64, value), true);
}
/** MMX registers are the x87 significands; the instruction makes TOP 0 and every tag valid */
function mmx_state(record, inputs, type) {
	for (let i = 0; i < 8; i++) fill_lanes(inputs, record.view, Record.st(i), 8, type);
	if (inputs.chance(0.5)) { record.fsw = inputs.below(8) << 11; record.ftw = inputs.u32() & 255; }
}
/** Make the second operand the first, its negation, or one unit away: cancellation and equality */
function relate(record, inputs, first, rm, address, bytes, type) {
	const step = type === "pd" || type === "q" ? 8 : 4;
	for (let i = 0; i < bytes; i += step) {
		const at = i < 16 ? Record.xmm(first) + i : Record.ymm_high(first) + i - 16;
		let value = step === 8 ? record.view.getBigUint64(at, true) : BigInt(record.view.getUint32(at, true));
		switch (inputs.below(4)) {
			case 0: break;
			case 1: value ^= 1n << BigInt(step * 8 - 1); break;
			case 2: value ^= 1n; break;
			default: value ^= (1n << BigInt(step * 8 - 1)) | 1n;
		}
		if (typeof rm === "number") {
			const to = i < 16 ? Record.xmm(rm) + i : Record.ymm_high(rm) + i - 16;
			if (step === 8) record.view.setBigUint64(to, value, true); else record.view.setUint32(to, Number(value), true);
		} else if (address < 0x800000000000) poke(record, address + i, value, step);
	}
}
/** a * b + c with c close to -(a * b): what a fused operation gets right and a split one does not */
function fma_inputs(record, inputs, reg, v, rm, address, op, w) {
	const order = op >> 4;                                               // 9: r*m+v, A: v*r+m, B: v*m+r
	const step = w ? 8 : 4, f = new DataView(new ArrayBuffer(8));
	const get = (bits) => { if (w) { f.setBigUint64(0, bits); return f.getFloat64(0); } f.setUint32(0, bits); return f.getFloat32(0); };
	for (let i = 0; i < 16; i += step) {
		const a = w ? float64(inputs) : float32(inputs), b = w ? float64(inputs) : float32(inputs);
		const product = get(a) * get(b) * (inputs.chance(0.5) ? -1 : 1);
		if (w) f.setFloat64(0, product); else f.setFloat32(0, product);
		const c = w ? f.getBigUint64(0) : f.getUint32(0);
		const put_register = (r, value) => (w ? record.view.setBigUint64(Record.xmm(r) + i, BigInt(value), true) : record.view.setUint32(Record.xmm(r) + i, Number(value), true));
		const put_rm = (value) => { if (typeof rm === "number") put_register(rm, value); else if (address < 0x800000000000) poke(record, address + i, BigInt(value), step); };
		if (order === 9) { put_register(reg, a); put_rm(b); put_register(v, c); }
		else if (order === 10) { put_register(v, a); put_register(reg, b); put_rm(c); }
		else { put_register(v, a); put_rm(b); put_register(reg, c); }
	}
}

/** The shifts by an immediate: ModRM.reg extends the opcode, VEX.vvvv is the destination */
function shift_immediate(rng, at, { vex = false, mmx = false } = {}) {
	const [op, digit, name] = rng.pick([
		[0x71, 2, "psrlw"], [0x71, 4, "psraw"], [0x71, 6, "psllw"], [0x72, 2, "psrld"], [0x72, 4, "psrad"], [0x72, 6, "pslld"],
		[0x73, 2, "psrlq"], [0x73, 6, "psllq"], ...(mmx ? [] : [[0x73, 3, "psrldq"], [0x73, 7, "pslldq"]]),
	]);
	const l = vex ? rng.below(2) : 0, count = rng.chance(0.8) ? rng.below(70) : rng.u32();
	const spec = { map: 1, op, reg: digit, rm: rng.below(16), imm: imm8(count) };
	if (vex) spec.vex = { l, pp: 1, v: rng.below(16) };
	else spec.prefixes = mmx ? [] : [0x66];
	return { ...plain(`${vex ? "v" : ""}${name} i${vex ? (l ? ".256" : ".128") : ""}`, encode(spec), M.NONE, (record, inputs) => { if (mmx) mmx_state(record, inputs, "w"); }, "w"), feature: vex ? (l ? "AVX2" : "AVX") : undefined };
}
function gather(rng, at) {
	const op = 0x90 + rng.below(4), w = rng.below(2), l = rng.below(2);
	const distinct = [rng.below(16)];
	while (distinct.length < 3) { const r = rng.below(16); if (!distinct.includes(r) || rng.chance(0.02)) distinct.push(r); }
	const [reg, index, mask_register] = distinct, base = rng.pick([0, 1, 2, 3, 6, 7, 8, 11, 12, 13, 14, 15]), scale = rng.below(4);
	const rm = { base, index, scale, disp: rng.pick([0, 8, -64, 1024]) };
	const qword_index = op & 1;
	const name = `vgather${qword_index ? "q" : "d"}${op >= 0x92 ? "p" : ""}${w ? "q/d" : "d/s"}${l ? ".256" : ".128"}`;
	return {
		...plain(name, encode({ at, map: 2, op, reg, rm, w, vex: { l, pp: 1, v: mask_register } }), { ...M.NONE, on_fault: M.gather_fault(reg, mask_register), reasons: ["gather-fault"] }, (record, inputs) => {
			const origin = (inputs.chance(0.5) ? L.WINDOW_HIGH : L.WINDOW_LOW) + L.WIN_A_OFFSET + 128;
			record.set_gpr(base, BigInt(origin - rm.disp));
			const reach = 120 >> scale;
			const step = qword_index ? 8 : 4;
			for (let i = 0; i < 32; i += step) {
				const at = i < 16 ? Record.xmm(index) + i : Record.ymm_high(index) + i - 16;
				let value = inputs.int(-reach, reach);
				if (inputs.chance(0.02)) value = (0x2000 >> scale) + inputs.below(64);        // the absent page
				if (qword_index) record.view.setBigInt64(at, BigInt(value), true); else record.view.setInt32(at, value, true);
			}
		}, "d"),
		feature: "AVX2",
	};
}
function vector_misc(rng, at) {
	switch (rng.below(4)) {
		case 0: return { ...plain("vzeroupper/all", encode({ map: 1, op: 0x77, vex: { l: rng.below(2), pp: 0, v: 0 } })), feature: "AVX" };
		case 1: return { ...plain("vmaskmovdqu", [...(rng.below(2) ? encode({ map: 1, op: 0xf7, reg: rng.below(16), rm: rng.below(16), vex: { l: 0, pp: 1, v: 0 } }) : encode({ prefixes: [0x66], map: 1, op: 0xf7, reg: rng.below(16), rm: rng.below(16) }))], M.NONE,
			(record, inputs) => record.set_gpr(7, operand_address(inputs, 16, { faults: false }))), feature: "AVX" };
		case 2: return modrm_test(rng, at, "ldmxcsr", 32, { map: 1, op: 0xae, reg: 2 }, {
			need_memory: true,
			setup(record, inputs, address) { if (inputs.chance(0.9) && address < 0x800000000000) poke(record, address, BigInt(inputs.u32() & 0xffff), 4); },
		});
		default: return modrm_test(rng, at, "stmxcsr", 32, { map: 1, op: 0xae, reg: 3 }, { need_memory: true, setup(record, inputs) { record.mxcsr = mxcsr(inputs); } });
	}
}

const PACKED_AND_SHIFTS = (options) => (rng, at) => (rng.chance(0.1) ? shift_immediate(rng, at, options) : vector_test(rng, at, PACKED, options));
export const TABLES = { FLOAT, CONVERT, PACKED, SHUFFLE, MOVE, AVX_ONLY, FMA };
export { vector_test, shift_immediate };
export const GROUPS = {
	"sse-float": (rng, at) => vector_test(rng, at, FLOAT),
	"sse-convert": (rng, at) => vector_test(rng, at, CONVERT),
	"sse-integer": PACKED_AND_SHIFTS({}),
	"sse-shuffle": (rng, at) => vector_test(rng, at, SHUFFLE),
	"sse-move": (rng, at) => (rng.chance(0.08) ? vector_misc(rng, at) : vector_test(rng, at, MOVE)),
	mmx: (rng, at) => (rng.chance(0.05) ? plain("emms", [0x0f, 0x77], M.NONE, (record, inputs) => mmx_state(record, inputs, "q")) : PACKED_AND_SHIFTS({ mmx: true })(rng, at)),
	"avx-float": (rng, at) => vector_test(rng, at, rng.chance(0.75) ? FLOAT : CONVERT, { vex: true }),
	"avx-integer": PACKED_AND_SHIFTS({ vex: true }),
	"avx-shuffle": (rng, at) => (rng.chance(0.1) ? gather(rng, at) : vector_test(rng, at, rng.pick([SHUFFLE, MOVE, AVX_ONLY, AVX_ONLY]), { vex: true })),
	fma: (rng, at) => vector_test(rng, at, FMA, { vex: true }),
};
