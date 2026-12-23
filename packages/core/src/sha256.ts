/**
 * Incremental SHA-256 (FIPS 180-4).
 *
 * WebCrypto's `digest()` is one-shot: hashing a snapshot container with it
 * needs the complete container in memory, which is exactly what the streaming
 * snapshot path avoids. This class hashes the same bytes piece by piece so a
 * streamed `wmsnap-chunks/1` manifest carries the same whole-container digest
 * the buffered path computes. Per-chunk digests still use WebCrypto.
 *
 * It is used for integrity, not for secrets: nothing here is constant-time.
 */

// The round constants are the first 32 bits of the fractional parts of the
// cube roots of the first 64 primes.
const K = new Int32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const BLOCK = 64;

export class Sha256 {
	private readonly h = new Int32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
	]);
	private readonly w = new Int32Array(64);
	private readonly pending = new Uint8Array(BLOCK);
	private pendingBytes = 0;
	private totalBytes = 0;
	private finished = false;

	update(bytes: Uint8Array): this {
		if (this.finished) throw new Error("sha256: update after digest");
		this.totalBytes += bytes.byteLength;
		let offset = 0;
		if (this.pendingBytes > 0) {
			const take = Math.min(BLOCK - this.pendingBytes, bytes.byteLength);
			this.pending.set(bytes.subarray(0, take), this.pendingBytes);
			this.pendingBytes += take;
			offset = take;
			if (this.pendingBytes < BLOCK) return this;
			this.compress(this.pending, 0, 1);
			this.pendingBytes = 0;
		}
		const blocks = Math.floor((bytes.byteLength - offset) / BLOCK);
		this.compress(bytes, offset, blocks);
		offset += blocks * BLOCK;
		if (offset < bytes.byteLength) {
			this.pending.set(bytes.subarray(offset), 0);
			this.pendingBytes = bytes.byteLength - offset;
		}
		return this;
	}

	/** Finish and return the lowercase hex digest. The instance is spent afterwards. */
	digestHex(): string {
		if (this.finished) throw new Error("sha256: digest was already taken");
		const bits = this.totalBytes * 8;
		const tail = new Uint8Array(this.pendingBytes + 9 <= BLOCK ? BLOCK : 2 * BLOCK);
		tail.set(this.pending.subarray(0, this.pendingBytes));
		tail[this.pendingBytes] = 0x80;
		const view = new DataView(tail.buffer);
		view.setUint32(tail.byteLength - 8, Math.floor(bits / 0x1_0000_0000));
		view.setUint32(tail.byteLength - 4, bits >>> 0);
		this.compress(tail, 0, tail.byteLength / BLOCK);
		this.finished = true;
		let hex = "";
		for (const word of this.h) hex += (word >>> 0).toString(16).padStart(8, "0");
		return hex;
	}

	private compress(bytes: Uint8Array, start: number, blocks: number): void {
		const { h, w } = this;
		let h0 = h[0]!, h1 = h[1]!, h2 = h[2]!, h3 = h[3]!;
		let h4 = h[4]!, h5 = h[5]!, h6 = h[6]!, h7 = h[7]!;
		for (let block = 0, p = start; block < blocks; block++) {
			for (let i = 0; i < 16; i++, p += 4) {
				w[i] = (bytes[p]! << 24) | (bytes[p + 1]! << 16) | (bytes[p + 2]! << 8) | bytes[p + 3]!;
			}
			for (let i = 16; i < 64; i++) {
				const x = w[i - 15]!;
				const y = w[i - 2]!;
				const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
				const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
				w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
			}
			let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, k = h7;
			for (let i = 0; i < 64; i++) {
				const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
				const t1 = (k + s1 + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
				const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
				const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
				k = g;
				g = f;
				f = e;
				e = (d + t1) | 0;
				d = c;
				c = b;
				b = a;
				a = (t1 + t2) | 0;
			}
			h0 = (h0 + a) | 0;
			h1 = (h1 + b) | 0;
			h2 = (h2 + c) | 0;
			h3 = (h3 + d) | 0;
			h4 = (h4 + e) | 0;
			h5 = (h5 + f) | 0;
			h6 = (h6 + g) | 0;
			h7 = (h7 + k) | 0;
		}
		h[0] = h0;
		h[1] = h1;
		h[2] = h2;
		h[3] = h3;
		h[4] = h4;
		h[5] = h5;
		h[6] = h6;
		h[7] = h7;
	}
}
