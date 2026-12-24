// Generates and runs one batch on the host, in v64's interpreter and in its
// page tier, and compares all three.
import { L } from "./layout.mjs";
import { Rng } from "./rng.mjs";
import { build_batch, record_of, test_address } from "./batch.mjs";
import { compare } from "./compare.mjs";
import { NONE } from "./masks.mjs";
import { run_native } from "./native.mjs";
import { Guest } from "./v64.mjs";
import { GROUPS } from "./groups/index.mjs";
import { explain } from "../known-divergences.mjs";

export const MODES = ["interpreter", "jit"];

/** Slot `slot` of batch `batch` of a group: the same for a seed, whatever else runs */
export function generate_slot(seed, group, batch, slot, features) {
	const name = [seed, group, batch, slot];
	for (let attempt = 0; ; attempt++) {
		const test = GROUPS[group](new Rng(...name, attempt), test_address(slot));
		if (test.feature && features && !features.has(test.feature)) continue;
		return {
			...test,
			id: `${group}:${batch}:${slot}`,
			input: (record, pass) => test.input(record, new Rng(...name, attempt, "input", pass)),
		};
	}
}

/**
 * Runs `slots` (from generate_slot, or replayed) and returns
 * { cases, faults, divergences, hidden, modes, encodings }.
 * `tamper(output, mode)` changes v64's records first (the self-test).
 */
export async function run_slots(slots, passes, { modes = MODES, interpreter, tamper, wasm, x87_fast } = {}) {
	const batch = build_batch(slots, passes);
	const reference = run_native(batch);
	const results = {};
	for (const mode of modes) {
		const guest = mode === "interpreter" && interpreter ? interpreter : await Guest.boot({ jit: mode === "jit", wasm, x87_fast });
		results[mode] = guest.run(batch);
		if (guest !== interpreter) await guest.close();
		tamper?.(results[mode].output, mode, batch);
	}
	const divergences = [], hidden = {}, vectors = {};
	const mask_of = (slot, input) => (typeof slot.mask === "function" ? slot.mask(input) : slot.mask) || NONE;
	for (let pass = 0; pass < passes; pass++) {
		slots.forEach((slot, n) => {
			const input = record_of(batch.input, batch, n, pass), expected = record_of(reference.output, batch, n, pass);
			const mask = mask_of(slot, input);
			if (expected.vector !== -1) vectors[expected.vector] = (vectors[expected.vector] || 0) + 1;
			const report = (kind, a, b, fields) => divergences.push({
				kind, id: slot.id, pass, name: slot.name, bytes: Buffer.from(slot.bytes).toString("hex"), slot: n, fields,
				known: kind === "interpreter-jit" ? null : explain({ id: slot.id, name: slot.name, bytes: slot.bytes, address: test_address(n), input, expected: a, actual: b, fields }),
				input: input.bytes.toString("base64"),
			});
			for (const mode of modes) {
				const quiet = [];
				const fields = compare(expected, record_of(results[mode].output, batch, n, pass), mask, input, quiet);
				if (fields.length) report(mode, expected, record_of(results[mode].output, batch, n, pass), fields);
				for (const field of quiet) {
					const key = `${mask.reasons.join("+")}: ${field}`;
					((hidden[key] ??= { interpreter: 0, jit: 0 })[mode]) += 1;
				}
			}
			if (modes.length === 2) {
				// the two modes against each other, with nothing left out
				const [a, b] = modes.map((mode) => record_of(results[mode].output, batch, n, pass));
				const fields = compare(a, b, { ...NONE, estimate: mask.estimate, x87_ulps: mask.x87_ulps, on_fault: mask.on_fault }, input);
				if (fields.length) {
					const defined = compare(a, b, mask, input);
					if (defined.length) report("interpreter-jit", a, b, defined);
					else hidden["interpreter and JIT differ in an undefined field"] = (hidden["interpreter and JIT differ in an undefined field"] || 0) + 1;
				}
			}
		});
	}
	// stores outside the recorded windows
	for (const mode of modes) {
		for (let at = 0; at < L.WINDOW_SIZE; at++) {
			if ((at >= L.WIN_A_OFFSET && at < L.WIN_A_OFFSET + L.WIN_A_SIZE) || at >= L.WIN_B_OFFSET) continue;
			if (reference.window[at] !== results[mode].window[at]) {
				divergences.push({ kind: mode, id: slots[0].id.replace(/:\d+$/, ":*"), name: "stray store", bytes: "", fields: [{ field: `[${(L.WINDOW_LOW + at).toString(16)}]`, expected: String(reference.window[at]), actual: String(results[mode].window[at]) }] });
				break;
			}
		}
	}
	return {
		cases: slots.length * passes,
		encodings: slots.length,
		vectors,
		divergences,
		hidden,
		modes: Object.fromEntries(modes.map((mode) => {
			const { ledger, steps, compiled, rounds } = results[mode];
			return [mode, { ledger, steps, compiled, rounds }];
		})),
	};
}
