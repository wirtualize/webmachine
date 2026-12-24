/**
 * Incremental SHA-256 (FIPS 180-4).
 *
 * WebCrypto's `digest()` is one-shot: hashing a snapshot container with it
 * needs the complete container in memory, which is exactly what the streaming
 * snapshot path avoids. This hashes the same bytes piece by piece, so a
 * streamed `wmsnap-chunks/1` manifest carries the same whole-container digest
 * as a buffered one.
 *
 * The compression function is a small WebAssembly module, assembled below
 * instead of shipped as a binary blob. Plain JavaScript was measured at 18-50
 * MB/s in Chromium, slow enough to add half again to a save; WebAssembly has a
 * 32-bit rotate, and the backend cannot run without WebAssembly anyway.
 *
 * It is used for integrity, not for secrets: nothing here is constant-time.
 */

// The first 32 bits of the fractional parts of the cube roots of the first 64 primes.
const K = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

const BLOCK = 64;
/** Memory: the eight state words, then the input. One 64 KiB page. */
const INPUT = 64;
const INPUT_BYTES = 65536 - INPUT;

/* ---------- a minimal assembler: every expression is a list of opcodes ---------- */

type Code = number[];
const sleb = (value: number): Code => {
	const out: Code = [];
	for (let rest = value | 0; ; ) {
		const byte = rest & 0x7f;
		rest >>= 7;
		if ((rest === 0 && !(byte & 0x40)) || (rest === -1 && byte & 0x40)) return [...out, byte];
		out.push(byte | 0x80);
	}
};
const uleb = (value: number): Code => (value < 128 ? [value] : [(value & 0x7f) | 0x80, ...uleb(value >>> 7)]);
const sized = (code: Code): Code => [...uleb(code.length), ...code];
const constant = (value: number): Code => [0x41, ...sleb(value)];
const get = (local: number): Code => [0x20, local];
const set = (local: number, value: Code): Code => [...value, 0x21, local];
const load = (address: Code, offset: number): Code => [...address, 0x28, 2, ...uleb(offset)];
const store = (offset: number, value: Code): Code => [...constant(0), ...value, 0x36, 2, ...uleb(offset)];
const fold = (opcode: number, [first, ...rest]: Code[]): Code => [...first!, ...rest.flatMap((term) => [...term, opcode])];
const add = (...terms: Code[]): Code => fold(0x6a, terms);
const and = (...terms: Code[]): Code => fold(0x71, terms);
const or = (...terms: Code[]): Code => fold(0x72, terms);
const xor = (...terms: Code[]): Code => fold(0x73, terms);
const shr = (value: Code, bits: number): Code => [...value, ...constant(bits), 0x76];
const rotr = (value: Code, bits: number): Code => [...value, ...constant(bits), 0x78];

/** `compress(address, blocks)`: run `blocks` (at least one) 64-byte blocks into the state. */
function assemble(): Uint8Array<ArrayBuffer> {
	const address = 0;
	const blocks = 1;
	const temp = 2;
	const state = [3, 4, 5, 6, 7, 8, 9, 10];
	const word = (index: number): number => 11 + (index & 15);

	const body: Code = state.flatMap((local, i) => set(local, load(constant(0), i * 4)));
	const names = [...state];
	for (let i = 0; i < 64; i++) {
		if (i < 16) {
			// Big-endian input: swap the bytes with two rotations.
			body.push(...set(temp, load(get(address), i * 4)));
			body.push(
				...set(
					word(i),
					or(and(rotr(get(temp), 8), constant(0xff00ff00)), and(rotr(get(temp), 24), constant(0x00ff00ff))),
				),
			);
		} else {
			const x = get(word(i - 15));
			const y = get(word(i - 2));
			body.push(
				...set(
					word(i),
					add(
						get(word(i)),
						get(word(i - 7)),
						xor(rotr(x, 7), rotr(x, 18), shr(x, 3)),
						xor(rotr(y, 17), rotr(y, 19), shr(y, 10)),
					),
				),
			);
		}
		const [a, b, c, d, e, f, g, h] = names.map(get) as [Code, Code, Code, Code, Code, Code, Code, Code];
		body.push(
			...set(
				temp,
				add(
					h,
					xor(rotr(e, 6), rotr(e, 11), rotr(e, 25)),
					xor(g, and(e, xor(f, g))),
					constant(K[i]!),
					get(word(i)),
				),
			),
			...set(names[3]!, add(d, get(temp))),
			...set(
				names[7]!,
				add(get(temp), xor(rotr(a, 2), rotr(a, 13), rotr(a, 22)), or(and(a, b), and(c, or(a, b)))),
			),
		);
		// Rename instead of moving eight values: h becomes a, a becomes b, ...
		names.unshift(names.pop()!);
	}
	names.forEach((local, i) => body.push(...store(i * 4, add(load(constant(0), i * 4), get(local)))));
	body.push(...set(address, add(get(address), constant(BLOCK))));

	const loop = [0x03, 0x40, ...body, ...add(get(blocks), constant(-1)), 0x22, blocks, 0x0d, 0, 0x0b];
	const code = sized([1, 25, 0x7f, ...loop, 0x0b]);
	const name = (text: string): Code => sized([...text].map((char) => char.charCodeAt(0)));
	const section = (id: number, content: Code): Code => [id, ...sized(content)];
	return new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
		...section(1, [1, 0x60, 2, 0x7f, 0x7f, 0]), // (i32, i32) -> ()
		...section(3, [1, 0]),
		...section(5, [1, 0, 1]), // one page
		...section(7, [2, ...name("memory"), 2, 0, ...name("compress"), 0, 0]),
		...section(10, [1, ...code]),
	]);
}

let compiled: WebAssembly.Module | undefined;

export class Sha256 {
	private readonly compress: (address: number, blocks: number) => void;
	private readonly memory: Uint8Array;
	/** Input bytes waiting at `INPUT`. */
	private pending = 0;
	private total = 0;
	private finished = false;

	constructor() {
		compiled ??= new WebAssembly.Module(assemble());
		const { memory, compress } = new WebAssembly.Instance(compiled).exports as {
			memory: WebAssembly.Memory;
			compress: (address: number, blocks: number) => void;
		};
		this.compress = compress;
		this.memory = new Uint8Array(memory.buffer);
		new Uint32Array(memory.buffer).set(H);
	}

	update(bytes: Uint8Array): this {
		if (this.finished) throw new Error("sha256: update after digest");
		this.total += bytes.byteLength;
		for (let offset = 0; offset < bytes.byteLength; ) {
			const take = Math.min(INPUT_BYTES - this.pending, bytes.byteLength - offset);
			this.memory.set(bytes.subarray(offset, offset + take), INPUT + this.pending);
			this.pending += take;
			offset += take;
			this.flush();
		}
		return this;
	}

	/** Finish and return the lowercase hex digest. The instance is spent afterwards. */
	digestHex(): string {
		if (this.finished) throw new Error("sha256: digest was already taken");
		const bits = this.total * 8;
		const tail = new Uint8Array(this.pending + 9 <= BLOCK ? BLOCK - this.pending : 2 * BLOCK - this.pending);
		tail[0] = 0x80;
		const view = new DataView(tail.buffer);
		view.setUint32(tail.byteLength - 8, Math.floor(bits / 0x1_0000_0000));
		view.setUint32(tail.byteLength - 4, bits >>> 0);
		this.update(tail);
		this.finished = true;
		let hex = "";
		for (const word of new Uint32Array(this.memory.buffer, 0, 8)) hex += word.toString(16).padStart(8, "0");
		return hex;
	}

	/** Hash the whole blocks that are waiting; keep the rest at the front. */
	private flush(): void {
		const blocks = Math.floor(this.pending / BLOCK);
		if (blocks === 0) return;
		this.compress(INPUT, blocks);
		this.memory.copyWithin(INPUT, INPUT + blocks * BLOCK, INPUT + this.pending);
		this.pending -= blocks * BLOCK;
	}
}
