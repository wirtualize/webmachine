// The tester's own test: change one bit of v64's result records, as a wrong
// instruction would, and require that exactly that case is reported. A flag
// the SDM leaves undefined must not be. (mutations/ patches v64 itself.)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { HERE, L } from "./layout.mjs";
import { Record } from "./batch.mjs";
import { MODES, run_slots } from "./run.mjs";
import { FIELDS, slot_of } from "./cases.mjs";
import { KNOWN } from "../known-divergences.mjs";
import { base_input } from "./values.mjs";
import { Rng } from "./rng.mjs";
import * as M from "./masks.mjs";

export async function self_test({ wasm } = {}) {
	const one = (name, bytes, mask) => ({ name, bytes, mask, id: "self-test", input: (record, pass) => base_input(record, new Rng("self-test", name, pass)) });
	const slots = [
		one("add", [0x48, 0x01, 0xd8]),                       // add rax, rbx
		one("and", [0x48, 0x21, 0xd8], M.LOGIC),              // and rax, rbx: AF undefined
		one("ud2", [0x0f, 0x0b]),
	];
	const passes = 4, pass_size = slots.length * L.RECORD_SIZE;
	const at = (slot, pass, offset) => pass * pass_size + slot * L.RECORD_SIZE + offset;
	const faults = [
		["rax bit 0", 0, 0, 1], ["r15 bit 63", 0, 127, 0x80], ["rsp", 0, 32, 8], ["CF", 0, L.REC_RFLAGS, 1], ["OF", 0, L.REC_RFLAGS + 1, 8], ["AF of ADD", 0, L.REC_RFLAGS, 16],
		["ZF of AND", 1, L.REC_RFLAGS, 64], ["vector", 2, L.REC_VECTOR, 1], ["error code", 2, L.REC_ERROR, 4], ["fault RIP", 2, L.REC_RIP, 1], ["CR2", 2, L.REC_CR2, 1],
		["x87 control", 0, L.REC_XSAVE, 1], ["x87 status", 0, L.REC_XSAVE + 2, 1], ["x87 tags", 0, L.REC_XSAVE + 4, 1], ["MXCSR", 0, L.REC_XSAVE + 24, 1],
		["ST0 significand", 0, Record.st(0), 1], ["ST7 sign", 0, Record.st(7) + 9, 0x80], ["XMM0", 0, Record.xmm(0), 1], ["XMM15", 0, Record.xmm(15) + 15, 0x80], ["YMM15 high", 0, Record.ymm_high(15) + 15, 0x80],
		["memory, first byte", 0, L.REC_WIN_A, 1], ["memory, last byte", 0, L.RECORD_SIZE - 1, 0x80],
	];
	const clean = await run_slots(slots, passes, { wasm });
	const failures = clean.divergences.length ? ["self-test: the untouched cases diverge"] : [];
	let caught = 0;
	for (const mode of ["interpreter", "jit"]) {
		// one fault per pass and run: the rest of the batch must stay silent
		for (let first = 0; first < faults.length; first += passes) {
			const some = faults.slice(first, first + passes);
			const { divergences } = await run_slots(slots, passes, {
				wasm, modes: [mode],
				tamper: (output) => some.forEach(([, slot, offset, bit], pass) => { output[at(slot, pass, offset)] ^= bit; }),
			});
			some.forEach(([name, slot], pass) => {
				const hits = divergences.filter((d) => d.pass === pass);
				if (hits.length === 1 && hits[0].slot === slot && hits[0].fields.length === 1) caught++;
				else failures.push(`self-test: ${name} flipped in the ${mode}: ${hits.length} reports`);
			});
		}
	}
	const { divergences } = await run_slots(slots, passes, { wasm, modes: ["interpreter"], tamper: (output) => { output[at(1, 0, L.REC_RFLAGS)] ^= 16; } });
	if (divergences.length) failures.push("self-test: the undefined AF of AND was reported");
	return { injected: faults.length * 2, caught, quiet: 1, failures };
}

export const REPROS = path.join(HERE, "known-divergences.json");
const read_repros = () => {
	const repros = JSON.parse(fs.readFileSync(REPROS, "utf8")).cases;
	assert.deepEqual(repros.map((r) => r.id).sort(), KNOWN.map((k) => k.id).sort(), "known-divergences.json and .mjs list different entries (run --minimise)");
	return repros;
};
const values_of = (fields) => JSON.stringify(fields.map((f) => [f.field, f.actual]).sort());

/** The minimal cases of the known list: each must still diverge, in both modes, with exactly the recorded values */
export async function check_known({ wasm, print }) {
	const repros = read_repros(), failures = [];
	const { divergences } = await run_slots(repros.map((r) => slot_of(r, [r.input], r.mask)), 1, { wasm });
	for (const r of repros) {
		for (const mode of MODES) {
			const d = divergences.find((x) => x.id === r.id && x.kind === mode);
			if (!d) failures.push(`${r.id}: ${r.text} now agrees with the host in the ${mode}: remove the entry`);
			else if (!d.known?.includes(r.id) || values_of(d.fields) !== values_of(r.differs)) { failures.push(`${r.id}: ${r.text} diverges in a new way in the ${mode}`); print?.(d); }
		}
	}
	for (const d of divergences.filter((x) => x.kind === "interpreter-jit")) failures.push(`${d.id}: interpreter and JIT differ`);
	return { failures, still_failing: repros.length };
}

const OFFSETS = new Map([...FIELDS.map(([name, at, size]) => [name, [at, size]]), ["vector", [L.REC_VECTOR, 4]], ["error", [L.REC_ERROR, 4]], ["rip", [L.REC_RIP, 8]], ["cr2", [L.REC_CR2, 8]]]);
/** Changes to one excused field: { what, change(bytes, at, size) }; a flag has no other wrong value */
function gross(field) {
	const flip = (byte, bits) => (bytes, at) => { bytes[at + byte] ^= bits; };
	if (field.includes(".") && field !== "fsw.TOP") return [];
	if (field === "fsw.TOP") return [["another TOP", (bytes, at) => { bytes[at + 1] ^= 0x28; }]];
	if (field === "vector") return [["another vector", (bytes, at) => { bytes[at] = 6; bytes.fill(0, at + 1, at + 4); }]];
	if (field === "ftw") return [["all tags inverted", flip(0, 0xff)]];
	if (/^st\d$/.test(field)) return [["the other sign", flip(9, 0x80)], ["exponent off by 32", flip(8, 0x20)], ["significand off by a quarter", flip(7, 0x20)]];
	return [["the top bit", (bytes, at, size) => { bytes[at + size - 1] ^= 0x80; }], ["the low byte", flip(0, 0x5a)], ["every byte", (bytes, at, size) => { for (let i = 0; i < size; i++) bytes[at + i] ^= 0xff; }]];
}

/**
 * The known list's own test. For every entry its minimal case is changed
 * again: each excused field that has a value (not a flag) to grossly other
 * values, and fields the entry has no business with. All must be reported by
 * the matcher that random cases go through; where the change happens to
 * restore the host's value, by the replay.
 */
export async function known_self_test({ wasm }) {
	const repros = read_repros(), failures = [];
	const jobs = repros.map((r) => {
		const excused = new Set(r.differs.map((f) => f.field.split(".")[0]));
		const list = [null];
		for (const { field } of r.differs) for (const [what, change] of gross(field)) list.push({ what: `${field}: ${what}`, field: field.split(".")[0], change });
		const memory = FIELDS.map(([name]) => name).filter((name) => name.startsWith("[") && !excused.has(name));
		const register = FIELDS.map(([name]) => name).find((name) => /^st[2-6]$/.test(name) && !excused.has(name));
		for (const field of ["rbx", "r12", "xmm9", "ymm9h", memory[0], memory.at(-1), register, "fcw", "mxcsr"]) {
			if (excused.has(field)) continue;
			list.push({ what: `${field}, which it does not write`, field, change: (bytes, at) => { bytes[at + (field === "mxcsr" ? 1 : 0)] ^= 0x20; } });
		}
		return list;
	});
	const passes = Math.max(...jobs.map((j) => j.length)), pass_size = repros.length * L.RECORD_SIZE;
	const slots = repros.map((r) => slot_of(r, Array(passes).fill(r.input), r.mask));
	let injected = 0, caught = 0;
	for (const mode of MODES) {
		const { divergences } = await run_slots(slots, passes, {
			wasm, modes: [mode],
			tamper: (output) => jobs.forEach((list, slot) => list.forEach((job, pass) => {
				if (!job) return;
				const [at, size] = OFFSETS.get(job.field);
				job.change(output, pass * pass_size + slot * L.RECORD_SIZE + at, size);
			})),
		});
		const of = new Map(divergences.map((d) => [`${d.id}/${d.pass}`, d]));
		repros.forEach((r, slot) => jobs[slot].forEach((job, pass) => {
			const d = of.get(`${r.id}/${pass}`);
			if (!job) { if (!d?.known?.includes(r.id)) failures.push(`self-test: ${r.id} is not excused in the ${mode}`); return; }
			injected++;
			const agrees = !d || !d.fields.some((f) => f.field.split(".")[0] === job.field);
			if (agrees ? !d || values_of(d.fields) !== values_of(r.differs) : d.known === null) caught++;
			else failures.push(`self-test: ${r.id} excuses a corrupted ${job.what} in the ${mode}`);
		}));
	}
	return { entries: repros.length, injected, caught, failures };
}
