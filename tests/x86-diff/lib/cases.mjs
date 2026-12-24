// Readable single cases: an input record as the fields that are not zero,
// and the reduction of a divergence to the fields it needs.
import { L, REGISTERS } from "./layout.mjs";
import { Record } from "./batch.mjs";

export const FIELDS = [
	...REGISTERS.map((name, i) => [name, i * 8, 8]), ["rflags", L.REC_RFLAGS, 8],
	["fcw", L.REC_XSAVE, 2], ["fsw", L.REC_XSAVE + 2, 2], ["ftw", L.REC_XSAVE + 4, 1], ["mxcsr", L.REC_XSAVE + 24, 4],
	...Array.from({ length: 8 }, (_, i) => ["st" + i, Record.st(i), 10]),
	...Array.from({ length: 16 }, (_, i) => ["xmm" + i, Record.xmm(i), 16]),
	...Array.from({ length: 16 }, (_, i) => [`ymm${i}h`, Record.ymm_high(i), 16]),
	...Array.from({ length: L.WIN_A_SIZE / 8 }, (_, i) => [`[${(L.WINDOW_LOW + L.WIN_A_OFFSET + i * 8).toString(16)}]`, L.REC_WIN_A + i * 8, 8]),
	...Array.from({ length: L.WIN_B_SIZE / 8 }, (_, i) => [`[${(L.WINDOW_LOW + L.WIN_B_OFFSET + i * 8).toString(16)}]`, L.REC_WIN_B + i * 8, 8]),
];
const DEFAULTS = { rflags: "202", fcw: "37f", mxcsr: "1f80", rsp: (L.WINDOW_LOW + L.WIN_A_OFFSET + 128).toString(16) };
const get = (bytes, at, size) => Buffer.from(bytes.subarray(at, at + size)).reverse().toString("hex").replace(/^0+(?=.)/, "");
const put = (bytes, at, size, hex) => Buffer.from(hex.padStart(size * 2, "0"), "hex").reverse().copy(bytes, at);

/** { field: hex } of every field that is not its default */
export function describe_input(bytes) {
	const result = {};
	for (const [name, at, size] of FIELDS) {
		const value = get(bytes, at, size);
		if (value !== (DEFAULTS[name] || "0")) result[name] = value;
	}
	return result;
}
export function apply_input(record, fields) {
	for (const [name, at, size] of FIELDS) put(record.bytes, at, size, fields[name] ?? DEFAULTS[name] ?? "0");
}
/** A slot that runs described inputs, one per pass */
export const slot_of = ({ name, bytes, id }, inputs, mask) => ({
	name, id, mask, bytes: [...Buffer.from(bytes, "hex")],
	input: (record, pass) => apply_input(record, inputs[pass] ?? inputs[0]),
});

/**
 * Drop every input field the divergence does not need. `fails(inputs)`
 * resolves to, for each candidate, whether it still diverges the same way.
 */
export async function minimise(input, fails) {
	let current = input;
	for (let round = 0; round < 6; round++) {
		const names = Object.keys(current);
		if (!names.length) break;
		const without = (removed) => Object.fromEntries(Object.entries(current).filter(([name]) => !removed.includes(name)));
		const single = await fails(names.map((name) => without([name])));
		let removable = names.filter((_, i) => single[i]);
		if (!removable.length) break;
		// all of them together, or the longest prefix that works
		const prefixes = removable.map((_, i) => without(removable.slice(0, removable.length - i)));
		const works = await fails(prefixes);
		const first = works.indexOf(true);
		if (first < 0) break;
		current = prefixes[first];
	}
	return current;
}
