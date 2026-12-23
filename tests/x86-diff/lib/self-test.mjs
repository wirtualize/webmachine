// The tester's own test: change one bit of v64's result records, as a wrong
// instruction would, and require that exactly that case is reported. A flag
// the SDM leaves undefined must not be. (mutations/ patches v64 itself.)
import { L } from "./layout.mjs";
import { Record } from "./batch.mjs";
import { run_slots } from "./run.mjs";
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
