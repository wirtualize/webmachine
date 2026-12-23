// A batch: up to MAX_SLOTS slots, each one tested instruction (or
// short sequence) with `passes` generated input states.
import { L } from "./layout.mjs";

export const MAX_SLOTS = L.CODE_SIZE / L.SLOT_SIZE - 1;
const EPILOGUE = 8 + 5 + 5 + 5;
export const MAX_TEST_BYTES = L.SLOT_SIZE - L.TEST_OFFSET - EPILOGUE;

/** Where the tested bytes of slot `n` run */
export const test_address = (n) => L.CODE_BASE + n * L.SLOT_SIZE + L.TEST_OFFSET;

/** One input or output record */
export class Record {
	constructor(buffer, offset) {
		this.bytes = buffer.subarray(offset, offset + L.RECORD_SIZE);
		this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, L.RECORD_SIZE);
	}
	gpr(n) { return this.view.getBigUint64(n * 8, true); }
	set_gpr(n, value) { this.view.setBigUint64(n * 8, BigInt.asUintN(64, BigInt(value)), true); }
	get rflags() { return Number(this.view.getBigUint64(L.REC_RFLAGS, true)); }
	set rflags(value) { this.view.setBigUint64(L.REC_RFLAGS, BigInt(value), true); }
	get vector() { return this.view.getInt32(L.REC_VECTOR, true); }
	get error() { return this.view.getUint32(L.REC_ERROR, true); }
	get rip() { return this.view.getBigUint64(L.REC_RIP, true); }
	get cr2() { return this.view.getBigUint64(L.REC_CR2, true); }
	get fcw() { return this.view.getUint16(L.REC_XSAVE, true); }
	set fcw(value) { this.view.setUint16(L.REC_XSAVE, value, true); }
	get fsw() { return this.view.getUint16(L.REC_XSAVE + 2, true); }
	set fsw(value) { this.view.setUint16(L.REC_XSAVE + 2, value, true); }
	/** The abridged tag word: bit n set when physical register n is not empty */
	get ftw() { return this.view.getUint8(L.REC_XSAVE + 4); }
	set ftw(value) { this.view.setUint8(L.REC_XSAVE + 4, value); }
	get mxcsr() { return this.view.getUint32(L.REC_XSAVE + 24, true); }
	set mxcsr(value) { this.view.setUint32(L.REC_XSAVE + 24, value, true); }
	/** Offsets within the record */
	static st(n) { return L.REC_XSAVE + 32 + n * 16; }
	static xmm(n) { return L.REC_XSAVE + 160 + n * 16; }
	static ymm_high(n) { return L.REC_XSAVE + 576 + n * 16; }
	/** The record offset behind a window address, or -1 */
	static window(address) {
		const at = address >= L.WINDOW_HIGH ? address - L.WINDOW_HIGH : address - L.WINDOW_LOW;
		if (at >= L.WIN_A_OFFSET && at < L.WIN_A_OFFSET + L.WIN_A_SIZE) return L.REC_WIN_A + at - L.WIN_A_OFFSET;
		if (at >= L.WIN_B_OFFSET && at < L.WIN_B_OFFSET + L.WIN_B_SIZE) return L.REC_WIN_B + at - L.WIN_B_OFFSET;
		return -1;
	}
}

/**
 * The code image and the input records of `slots`:
 * [{ bytes, input(record, pass) }], where input fills a zeroed record.
 */
export function build_batch(slots, passes) {
	if (slots.length > MAX_SLOTS) throw new Error(`${slots.length} slots, at most ${MAX_SLOTS}`);
	const pass_size = slots.length * L.RECORD_SIZE;
	if (pass_size * passes > L.AREA_SIZE) throw new Error("the batch's records do not fit");
	const code = Buffer.alloc((slots.length + 1) * L.SLOT_SIZE, 0xcc);
	const input = Buffer.alloc(pass_size * passes);
	const rel32 = (at, target) => code.writeInt32LE(target - (L.CODE_BASE + at + 4), at);
	slots.forEach((slot, n) => {
		if (slot.bytes.length > MAX_TEST_BYTES) throw new Error(`${slot.name}: ${slot.bytes.length} bytes, at most ${MAX_TEST_BYTES}`);
		let at = n * L.SLOT_SIZE;
		const next = L.CODE_BASE + at + L.SLOT_SIZE;
		const put = (...bytes) => { for (const b of bytes) code[at++] = b; };
		put(0x41, 0xbf); code.writeUInt32LE(n * L.RECORD_SIZE, at); at += 4;  // mov r15d, offset
		put(0xe8); rel32(at, L.COMMON_BASE); at += 4;                          // call common_load
		put(0x49, 0x8b, 0x67, 0x20, 0x4d, 0x8b, 0x7f, 0x78);                   // mov rsp, .. ; mov r15, ..
		put(...slot.bytes);
		put(0x48, 0x89, 0x24, 0x25); code.writeUInt32LE(L.SAVE_RSP, at); at += 4;
		put(0xbc); code.writeUInt32LE(L.STACK_TOP, at); at += 4;
		put(0xe8); rel32(at, L.COMMON_BASE + 16); at += 4;                     // call common_save
		put(0xe9); rel32(at, next); at += 4;
		for (let pass = 0; pass < passes; pass++) {
			const record = new Record(input, pass * pass_size + n * L.RECORD_SIZE);
			record.view.setBigUint64(L.REC_NEXT, BigInt(next), true);
			record.view.setBigUint64(L.REC_XSAVE + 512, 7n, true);     // XSTATE_BV
			slot.input(record, pass);
		}
	});
	const end = slots.length * L.SLOT_SIZE;
	Buffer.from([0xff, 0x24, 0x25]).copy(code, end);                           // jmp [EXIT_PTR]
	code.writeUInt32LE(L.EXIT_PTR, end + 3);
	return { code, input, slots: slots.length, passes, pass_size };
}

export const record_of = (buffer, batch, slot, pass) => new Record(buffer, pass * batch.pass_size + slot * L.RECORD_SIZE);
