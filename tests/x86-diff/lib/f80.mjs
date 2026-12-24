// A model of v64's 80-bit arithmetic (Berkeley SoftFloat's extF80 add, sub,
// mul, div and conversion to binary64 at the x87 precision and rounding
// controls), on exact integers. It predicts what v64's algorithms return
// where they are wrong, so that only that value is excused. Values are
// { s: sign, e: biased exponent, m: significand }; pseudo-denormals and
// unsupported encodings are not modelled.
const J = 1n << 63n, MASK = (1n << 64n) - 1n;
export const IE = 1, ZE = 4, OE = 8, UE = 16, PE = 32;

export const f80 = (hex) => { const v = BigInt("0x" + hex); return { s: Number(v >> 79n) & 1, e: Number(v >> 64n) & 0x7fff, m: v & MASK }; };
export const hex80 = ({ s, e, m }) => (((BigInt(s) << 15n) | BigInt(e)) << 64n | m).toString(16).padStart(20, "0");
export const is_nan = (x) => x.e === 0x7fff && x.m !== J;
export const is_inf = (x) => x.e === 0x7fff && x.m === J;
export const is_zero = (x) => x.e === 0 && x.m === 0n;
export const quiet = (x) => ({ ...x, m: x.m | (3n << 62n) });
export const is_snan = (x) => is_nan(x) && !(x.m >> 62n & 1n);
/** SoftFloat's default NaN; fpu.rs returns the same with a positive sign for a stack fault */
export const DEFAULT = { s: 1, e: 0x7fff, m: 3n << 62n }, STACK_NAN = { s: 0, e: 0x7fff, m: 3n << 62n };
const INF = (s) => ({ s, e: 0x7fff, m: J }), ZERO = (s) => ({ s, e: 0, m: 0n });
/** The value as [significand, exponent of its last bit] */
const parts = (x) => [x.m, Math.max(x.e, 1) - 16383 - 63];
const length = (v) => v.toString(2).length;

export class Arithmetic {
	/** fcw: the x87 control word */
	constructor(fcw) {
		this.bits = [24, 64, 53, 64][(fcw >> 8) & 3];
		this.rc = (fcw >> 10) & 3;                     // nearest, down, up, zero
		this.flags = 0;
	}
	/** Whether to go up from q for a remainder (0, below, at, above the half as 0 to 3) */
	up(s, q, part, rc = this.rc) {
		if (part === 0) return false;
		if (rc === 0) return part === 3 || (part === 2 && (q & 1n) === 1n);
		return rc === 1 ? s === 1 : rc === 2 ? s === 0 : false;
	}
	/** floor(n / d * 2^-shift) and what is left */
	static divide(n, d, shift) {
		if (shift < 0) n <<= BigInt(-shift); else d <<= BigInt(shift);
		const q = n / d, r = n % d, twice = 2n * r;
		return [q, r === 0n ? 0 : twice < d ? 1 : twice === d ? 2 : 3];
	}
	/** Round (-1)^s * n / d * 2^exponent */
	round(s, n, d, exponent, bits = this.bits, bias = 16383, top = 0x7fff) {
		if (n === 0n) return ZERO(s);
		const digits = bias === 16383 ? 64 : 53;
		// the exponent of the leading bit
		let lead = length(n) - length(d) + exponent;
		if (exponent - lead >= 0 ? n << BigInt(exponent - lead) < d : n < d << BigInt(lead - exponent)) lead--;
		const least = 1 - bias;                        // of a normal number
		let [q, part] = Arithmetic.divide(n, d, lead - bits + 1 - exponent);
		const free = q + (this.up(s, q, part) ? 1n : 0n);
		const tiny = lead < least && !(lead === least - 1 && free >> BigInt(bits) === 1n);
		let last = lead - bits + 1;
		if (lead < least) { last = least - bits + 1; [q, part] = Arithmetic.divide(n, d, last - exponent); }
		if (part !== 0) this.flags |= PE | (tiny ? UE : 0);
		if (this.up(s, q, part)) q += 1n;
		if (q === 0n) return ZERO(s);
		lead = length(q) - 1 + last;
		if (lead + bias >= top) {
			this.flags |= OE | PE;
			const away = this.rc === 0 || (this.rc === 1 && s === 1) || (this.rc === 2 && s === 0);
			return away ? INF(s) : { s, e: 0x7ffe, m: ((1n << BigInt(bits)) - 1n) << BigInt(64 - bits) };
		}
		// (as an 80-bit value: a binary64 denormal is normalized)
		if (lead < -16382) return { s, e: 0, m: q << BigInt(last + 16382 + 63) };
		return { s, e: lead + 16383, m: q << BigInt(64 - length(q)) };
	}
	/** A NaN from an earlier step stays (an operand that is one is the caller's case) */
	mul(a, b) {
		if (is_nan(a) || is_nan(b)) return quiet(is_nan(a) ? a : b);
		const s = a.s ^ b.s;
		if (is_inf(a) || is_inf(b)) {
			if (is_zero(a) || is_zero(b)) { this.flags |= IE; return DEFAULT; }
			return INF(s);
		}
		const [ma, ea] = parts(a), [mb, eb] = parts(b);
		return this.round(s, ma * mb, 1n, ea + eb);
	}
	div(a, b) {
		const s = a.s ^ b.s;
		if (is_inf(a)) { if (is_inf(b)) { this.flags |= IE; return DEFAULT; } return INF(s); }
		if (is_inf(b)) return ZERO(s);
		if (is_zero(b)) { this.flags |= is_zero(a) ? IE : ZE; return is_zero(a) ? DEFAULT : INF(s); }
		const [ma, ea] = parts(a), [mb, eb] = parts(b);
		return this.round(s, ma, mb, ea - eb);
	}
	sub(a, b) {
		if (is_nan(a) || is_nan(b)) return quiet(is_nan(a) ? a : b);
		b = { ...b, s: b.s ^ 1 };
		if (is_inf(a)) { if (is_inf(b) && a.s !== b.s) { this.flags |= IE; return DEFAULT; } return INF(a.s); }
		if (is_inf(b)) return INF(b.s);
		const [ma, ea] = parts(a), [mb, eb] = parts(b), low = Math.min(ea, eb);
		const sum = (a.s ? -ma : ma) * (1n << BigInt(ea - low)) + (b.s ? -mb : mb) * (1n << BigInt(eb - low));
		if (sum === 0n) return ZERO(a.s === b.s ? a.s : this.rc === 1 ? 1 : 0);
		return this.round(sum < 0n ? 1 : 0, sum < 0n ? -sum : sum, 1n, low);
	}
	/** To an integral value; `rc` 3 truncates. No flags (raise_inexact is false in v64) */
	integral(a, rc = this.rc) {
		if (is_inf(a) || is_zero(a)) return a;
		const [m, e] = parts(a);
		if (e >= 0) return a;
		const [q, part] = Arithmetic.divide(m, 1n, -e);
		const v = q + (this.up(a.s, q, part, rc) ? 1n : 0n);
		return v === 0n ? ZERO(a.s) : { s: a.s, e: length(v) - 1 + 16383, m: v << BigInt(64 - length(v)) };
	}
	/** To binary64 and back, with the conversion's flags */
	binary64(a) {
		if (is_inf(a) || is_zero(a)) return a;
		const [m, e] = parts(a);
		const r = this.round(a.s, m, 1n, e, 53, 1023, 0x7ff);
		return r.e === 0x7ffe ? { s: a.s, e: 16383 + 1023, m: ((1n << 53n) - 1n) << 11n } : r;
	}
}
/** An integral value as an integer, or null for an infinity */
export const to_integer = (x) => {
	if (is_inf(x)) return null;
	const [m, e] = parts(x), v = e >= 0 ? m << BigInt(e) : m >> BigInt(-e);
	return x.s ? -v : v;
};
/** |a - b| <= bound * 2^exponent, exactly; `scale`: an 80-bit factor of the bound */
export function within(a, b, terms) {
	const [ma, ea] = parts(a), [mb, eb] = parts(b);
	const list = terms.map(({ scale, exponent }) => { const [m, e] = parts(scale); return [m, e + exponent]; });
	const low = Math.min(ea, eb, ...list.map(([, e]) => e));
	const at = (m, e) => m << BigInt(e - low);
	let d = (a.s ? -at(ma, ea) : at(ma, ea)) - (b.s ? -at(mb, eb) : at(mb, eb));
	if (d < 0n) d = -d;
	return d <= list.reduce((sum, [m, e]) => sum + at(m, e), 0n);
}
export const ONE = { s: 0, e: 16383, m: J };
/** A binary64 value held as an 80-bit one, as a JavaScript number, and back */
const view = new DataView(new ArrayBuffer(8));
export function to_number({ s, e, m }) {
	if (e === 0 && m === 0n) return s ? -0 : 0;
	return (s ? -1 : 1) * Number(m >> 11n) * 2 ** (e - 16383 - 52);      // (no denormals reach this)
}
export function from_number(x) {
	view.setFloat64(0, x);
	const v = view.getBigUint64(0), e = Number(v >> 52n & 0x7ffn), fraction = v & 0xfffffffffffffn, s = Number(v >> 63n);
	return e === 0 ? { s, e: 0, m: 0n } : { s, e: e - 1023 + 16383, m: J | fraction << 11n };
}
