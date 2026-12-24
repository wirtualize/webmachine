// Deterministic random numbers (splitmix64 seeding, xoshiro128**). A stream is
// named, so one slot's bytes and inputs do not depend on the slots before it.
export class Rng {
	constructor(...name) {
		let h = 0xcbf29ce484222325n;
		for (const c of name.join("/")) h = BigInt.asUintN(64, (h ^ BigInt(c.codePointAt(0))) * 0x100000001b3n);
		const next = () => {
			h = BigInt.asUintN(64, h + 0x9e3779b97f4a7c15n);
			let z = h;
			z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
			z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
			return z ^ (z >> 31n);
		};
		const [x, y] = [next(), next()];
		this.s = [Number(x & 0xffffffffn), Number(x >> 32n), Number(y & 0xffffffffn), Number(y >> 32n) | 1];
	}
	u32() {
		const s = this.s;
		const r = Math.imul(s[1], 5);
		const result = Math.imul((r << 7) | (r >>> 25), 9) >>> 0;
		const t = s[1] << 9;
		s[2] ^= s[0];
		s[3] ^= s[1];
		s[1] ^= s[2];
		s[0] ^= s[3];
		s[2] ^= t;
		s[3] = (s[3] << 11) | (s[3] >>> 21);
		return result;
	}
	u64() {
		return (BigInt(this.u32()) << 32n) | BigInt(this.u32());
	}
	/** An integer in [0, n) */
	below(n) {
		return Math.floor((this.u32() / 0x100000000) * n);
	}
	int(low, high) {
		return low + this.below(high - low + 1);
	}
	chance(p) {
		return this.u32() < p * 0x100000000;
	}
	pick(list) {
		return list[this.below(list.length)];
	}
}
