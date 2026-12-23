#!/usr/bin/env node
// Checks the tester and the proposed fixes with changed builds of v64
// (about four minutes; needs the Rust toolchain of `pnpm setup:v64`):
//   mutations/*.patch  break one handler each: the gate's cases must report it
//   proposed/*.patch   with all of them, no entry of the known list that
//                      names a patch may occur any more, and nothing new
// Writes results/variants.json.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BUILD_DIR, HERE, V64_COMMIT } from "./lib/layout.mjs";

const RUN = path.join(HERE, "run.mjs"), SEED = "20261223";
// where each mutation must show, and the modes that run the broken handler
const MUTATIONS = [
	{ name: "interpreter-sbb-carry", groups: "alu,flag-use,sequence-integer", modes: ["interpreter"] },
	{ name: "jit-adc-carry", groups: "alu,flag-use,sequence-integer", modes: ["jit"], only: true },
	{ name: "pmulhrsw-rounding", groups: "sse-integer,avx-integer", modes: ["interpreter"] },
];
const run = (args, env = {}) => new Promise((resolve) => {
	const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
	let text = "";
	child.stdout.on("data", (d) => { text += d; });
	child.stderr.on("data", (d) => { text += d; });
	child.on("close", (status) => resolve({ status, text }));
});
const failures = [], results = { v64: V64_COMMIT, date: new Date().toISOString().slice(0, 10), mutations: {}, proposed: null };
const build = async (name, patches) => {
	const { status, text } = await run([path.join(HERE, "build-variant.mjs"), name, ...patches]);
	if (status !== 0) throw new Error(text);
	return text.trim().split("\n").at(-1);
};
const summary_of = async (wasm, name, groups, env) => {
	const out = path.join(BUILD_DIR, `variant-${name}.json`);
	const { text } = await run([RUN, "--fuzz", "--seed", SEED, "--count", "1", "--jobs", "1", "--wasm", wasm, "--out", out, ...(groups ? ["--groups", groups] : [])], env);
	if (!fs.existsSync(out)) throw new Error(text);
	const result = JSON.parse(fs.readFileSync(out, "utf8"));
	fs.rmSync(out);
	return result;
};
const proposed = fs.readdirSync(path.join(HERE, "proposed")).filter((f) => f.endsWith(".patch")).sort();

// at most three builds and runs at a time
const jobs = [
	async () => {
		const wasm = await build("proposed", proposed.map((f) => path.join(HERE, "proposed", f)));
		const { groups, cases } = await summary_of(wasm, "proposed", null, { X86_DIFF_PROPOSED: "1" });
		const unknown = Object.values(groups).reduce((n, g) => n + g.interpreter.unknown + g.jit.unknown + g.interpreter_vs_jit, 0);
		if (unknown) failures.push(`proposed: ${unknown} divergences that the patches should have removed, or new ones`);
		results.proposed = { patches: proposed, cases, unexplained: unknown };
		console.log(`proposed patches: ${cases} cases in each mode, ${unknown} unexplained divergences`);
	},
	...MUTATIONS.map(({ name, groups, modes, only }) => async () => {
		const wasm = await build(name, [path.join(HERE, "mutations", name + ".patch")]);
		const { groups: summary } = await summary_of(wasm, name, groups);
		const found = { interpreter: 0, jit: 0, "interpreter-jit": 0 };
		for (const g of Object.values(summary)) {
			found.interpreter += g.interpreter.unknown;
			found.jit += g.jit.unknown;
			found["interpreter-jit"] += g.interpreter_vs_jit;
		}
		for (const mode of modes) if (!found[mode]) failures.push(`mutation ${name} was not caught in the ${mode}`);
		if (only && found.interpreter) failures.push(`mutation ${name} of the JIT showed in the interpreter`);
		results.mutations[name] = found;
		console.log(`mutation ${name}: ${JSON.stringify(found)}`);
	}),
];
const queue = [...jobs];
await Promise.all([0, 1, 2].map(async () => { while (queue.length) await queue.shift()(); }));
fs.writeFileSync(path.join(HERE, "results/variants.json"), JSON.stringify(results, null, "\t") + "\n");
for (const f of failures) console.log("FAIL " + f);
console.log(failures.length ? "FAIL" : "PASS");
process.exit(failures.length ? 1 : 0);
