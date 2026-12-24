// Just enough decoding to know which memory a tested instruction addresses.
import { L } from "./layout.mjs";
import { Record } from "./batch.mjs";

/**
 * { op, map, prefixes, w, l, v, reg, rm (a register) or ea (BigInt) } of the
 * first instruction in `bytes` at `address`; `immediate`: bytes after ModRM.
 */
export function decode(bytes, input, address, immediate = 0) {
	let at = 0, rex = 0, map = 0, vex = null;
	const prefixes = [];
	while ([0x66, 0x67, 0xf0, 0xf2, 0xf3, 0x65].includes(bytes[at])) prefixes.push(bytes[at++]);
	if ((bytes[at] & 0xf0) === 0x40) rex = bytes[at++];
	if (bytes[at] === 0xc5) {
		vex = { r: bytes[at + 1] & 0x80 ? 0 : 1, x: 0, b: 0, w: 0, v: (~bytes[at + 1] >> 3) & 15, l: (bytes[at + 1] >> 2) & 1 };
		map = 1; at += 2;
	} else if (bytes[at] === 0xc4) {
		const [p, q] = [bytes[at + 1], bytes[at + 2]];
		vex = { r: p & 0x80 ? 0 : 1, x: p & 0x40 ? 0 : 1, b: p & 0x20 ? 0 : 1, w: q >> 7, v: (~q >> 3) & 15, l: (q >> 2) & 1 };
		map = p & 31; at += 3;
	} else if (bytes[at] === 0x0f) { map = 1; at++; }
	const { r, x, b, w } = vex || { r: (rex >> 2) & 1, x: (rex >> 1) & 1, b: rex & 1, w: (rex >> 3) & 1 };
	const op = bytes[at++], modrm = bytes[at++], mod = modrm >> 6;
	const result = { op, map, prefixes, w, l: vex?.l, v: vex?.v, reg: ((modrm >> 3) & 7) | (r << 3) };
	if (mod === 3) return { ...result, rm: (modrm & 7) | (b << 3) };
	const disp = (size) => { const v = size === 1 ? (bytes[at] << 24) >> 24 : bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24); at += size; return BigInt(v); };
	let ea = 0n;
	if ((modrm & 7) === 4) {
		const sib = bytes[at++], index = ((sib >> 3) & 7) | (x << 3), base = sib & 7;
		if (index !== 4) ea += input.gpr(index) << BigInt(sib >> 6);
		if (base === 5 && mod === 0) ea += disp(4); else ea += input.gpr(base | (b << 3));
	} else if ((modrm & 7) === 5 && mod === 0) {
		ea = disp(4) + BigInt(address + at + immediate);
	} else ea = input.gpr((modrm & 7) | (b << 3));
	if (mod === 1) ea += disp(1);
	if (mod === 2) ea += disp(4);
	if (prefixes.includes(0x67)) ea = BigInt.asUintN(32, ea);
	if (prefixes.includes(0x65)) ea += BigInt(L.WINDOW_HIGH);
	return { ...result, ea: BigInt.asUintN(64, ea) };
}
/** `size` bytes of a record's window at `address` as a number, or null */
export function load(record, address, size) {
	let value = 0n;
	for (let i = 0; i < size; i++) {
		const at = Record.window(Number(address) + i);
		if (at < 0) return null;
		value |= BigInt(record.bytes[at]) << BigInt(i * 8);
	}
	return value;
}
/** The address, in the low window, of a window address */
export const low_address = (address) => Number(address) - (Number(address) >= L.WINDOW_HIGH ? L.WINDOW_HIGH - L.WINDOW_LOW : 0);
