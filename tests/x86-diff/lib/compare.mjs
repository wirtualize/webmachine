// Compares two output records field by field under a mask.
import { FLAG, L, REGISTERS } from "./layout.mjs";
import { Record } from "./batch.mjs";

const hex = (v, n) => BigInt(v).toString(16).padStart(n, "0");
/** Little-endian bytes as one hexadecimal number */
const wide = (bytes) => Buffer.from(bytes).reverse().toString("hex");

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const as_float = (bits) => { u32[0] = bits; return f32[0]; };
const f64 = (view, at) => view.getFloat64(at, true);

/** Reciprocal estimates: both within the SDM's bound of the exact result, or bitwise equal */
function estimate_ok(kind, a, b, source) {
	if (a === b) return true;
	const x = as_float(source);
	const exact = kind === "rcp" ? 1 / x : 1 / Math.sqrt(x);
	if (!Number.isFinite(exact) || exact === 0) return false;
	// (results that underflow may be flushed; the host's decides then)
	return [a, b].every((bits) => Math.abs(as_float(bits) - exact) <= Math.abs(exact) * 1.5 * 2 ** -12);
}
/** The distance of two 80-bit values in units of the last place, large for unlike ones */
function ulps(a, b) {
	const value = (r) => (r.getUint16(8, true) & 0x7fff ? (BigInt(r.getUint16(8, true) & 0x7fff) << 63n) + (r.getBigUint64(0, true) & 0x7fffffffffffffffn) : r.getBigUint64(0, true));
	if ((a.getUint16(8, true) ^ b.getUint16(8, true)) & 0x8000) return 1n << 100n;
	const d = value(a) - value(b);
	return d < 0n ? -d : d;
}

const BITS = {
	rflags: FLAG,
	fsw: { IE: 1, DE: 2, ZE: 4, OE: 8, UE: 16, PE: 32, SF: 64, ES: 128, C0: 256, C1: 512, C2: 1024, TOP: 0x3800, C3: 0x4000, B: 0x8000 },
	mxcsr: { IE: 1, DE: 2, ZE: 4, OE: 8, UE: 16, PE: 32, control: 0xffc0 },
};
const nan32 = (v) => (v & 0x7fffffff) > 0x7f800000;
const nan64 = (v) => (v & 0x7fffffffffffffffn) > 0x7ff0000000000000n;

/**
 * The differences of `actual` from `expected`: [{ field, expected, actual }].
 * `hidden` collects the names of fields that differ only where the mask says
 * undefined.
 */
export function compare(expected, actual, mask, input, hidden = []) {
	const found = [];
	const differ = (field, a, b, digits) => found.push({ field, expected: hex(a, digits), actual: hex(b, digits) });
	if (expected.vector !== actual.vector) {
		found.push({ field: "vector", expected: String(expected.vector), actual: String(actual.vector) });
	} else if (expected.vector !== -1) {
		if (expected.error !== actual.error) differ("error", expected.error, actual.error, 4);
		if (expected.rip !== actual.rip) differ("rip", expected.rip, actual.rip, 8);
		if (expected.cr2 !== actual.cr2) differ("cr2", expected.cr2, actual.cr2, 16);
	}
	for (let i = 0; i < 16; i++) {
		const a = expected.gpr(i), b = actual.gpr(i);
		if (a === b) continue;
		if (mask.regs.includes(i)) hidden.push(REGISTERS[i]);
		else differ(REGISTERS[i], a, b, 16);
	}
	const fault = expected.vector !== -1 && mask.on_fault ? mask.on_fault : {};
	// status words by bit: "fsw.C1"
	const word = (name, a, b, ignored) => {
		if ((a ^ b) & ignored) hidden.push(name);
		if (((a ^ b) & ~ignored) === 0) return;
		for (const [bit, value] of Object.entries(BITS[name])) {
			if ((a ^ b) & ~ignored & value) differ(`${name}.${bit}`, a & value, b & value, 1);
		}
	};
	word("rflags", expected.rflags, actual.rflags, mask.flags);
	if (expected.fcw !== actual.fcw) differ("fcw", expected.fcw, actual.fcw, 4);
	word("fsw", expected.fsw, actual.fsw, (mask.fsw || 0) | (fault.x87_transition ? BITS.fsw.TOP : 0));
	if (expected.ftw !== actual.ftw && !fault.x87_transition) differ("ftw", expected.ftw, actual.ftw, 2);
	word("mxcsr", expected.mxcsr, actual.mxcsr, 0);

	const E = expected.bytes, A = actual.bytes;
	const range = (name, at, size) => {
		if (E.compare(A, at, at + size, at, at + size) === 0) return;
		found.push({ field: name, expected: wide(E.subarray(at, at + size)), actual: wide(A.subarray(at, at + size)) });
	};
	for (let i = 0; i < 8 && !fault.x87_transition; i++) {
		const at = Record.st(i);
		if (mask.x87_ulps && ulps(new DataView(E.buffer, E.byteOffset + at, 10), new DataView(A.buffer, A.byteOffset + at, 10)) <= mask.x87_ulps) continue;
		range("st" + i, at, 10);
	}
	for (let i = 0; i < 16; i++) {
		if (fault.xmm?.includes(i)) continue;
		if (mask.nan && mask.nan.reg === i) {
			const same = (at) => {
				if (mask.nan.double) {
					const [a, b] = [expected.view.getBigUint64(at, true), actual.view.getBigUint64(at, true)];
					return a === b || (nan64(a) && nan64(b));
				}
				const [a, b] = [expected.view.getUint32(at, true), actual.view.getUint32(at, true)];
				return a === b || (nan32(a) && nan32(b));
			};
			let ok = true;
			for (let at = 0; at < 16; at += mask.nan.double ? 8 : 4) ok &&= same(Record.xmm(i) + at) && same(Record.ymm_high(i) + at);
			if (ok) continue;
		}
		if (mask.estimate && mask.estimate.reg === i) {
			const { kind, lanes, source } = mask.estimate;
			let bad = false;
			for (let lane = 0; lane < 8; lane++) {
				const at = lane < 4 ? Record.xmm(i) + lane * 4 : Record.ymm_high(i) + (lane - 4) * 4;
				const [a, b] = [expected.view.getUint32(at, true), actual.view.getUint32(at, true)];
				if (lane < lanes ? !estimate_ok(kind, a, b, source(input, lane)) : a !== b) bad = true;
			}
			if (!bad) continue;
		}
		range("xmm" + i, Record.xmm(i), 16);
		range("ymm" + i + "h", Record.ymm_high(i), 16);
	}
	if (mask.memory || fault.memory) {
		if (E.compare(A, L.REC_WIN_A, L.RECORD_SIZE, L.REC_WIN_A, L.RECORD_SIZE)) hidden.push("memory");
	} else {
		for (let at = L.REC_WIN_A; at < L.RECORD_SIZE; at += 8) {
			const address = at < L.REC_WIN_B ? L.WINDOW_LOW + L.WIN_A_OFFSET + at - L.REC_WIN_A : L.WINDOW_LOW + L.WIN_B_OFFSET + at - L.REC_WIN_B;
			range("[" + address.toString(16) + "]", at, 8);
		}
	}
	return found;
}
