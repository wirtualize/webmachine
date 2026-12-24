#!/usr/bin/env node
// Differential instruction tests of v64 against the host CPU. See README.md.
//
//   node tests/x86-diff/run.mjs                      the gate (pnpm test:v64-diff)
//     --write                                        also write results/gate.json
//   node tests/x86-diff/run.mjs --fuzz               longer random run
//     --seed N --count CASES --groups a,b --jobs N --out FILE
//   node tests/x86-diff/run.mjs --case GROUP:BATCH:SLOT [--seed N] [--pass N]
//   node tests/x86-diff/run.mjs --minimise           rebuild known-divergences.json
//   --wasm FILE                                      test another build of v86.wasm
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fork, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUILD_DIR, HERE, V64_COMMIT, V64_DIR, V64_WASM } from "./lib/layout.mjs";
import { build_harness } from "./lib/native.mjs";
import { describe_input, minimise, slot_of } from "./lib/cases.mjs";
import { KNOWN } from "./known-divergences.mjs";
import { X87_CC } from "./lib/masks.mjs";
import { self_test } from "./lib/self-test.mjs";

const PASSES = 8, SLOTS = 512, GATE_SEED = 20261223;
const REPROS = path.join(HERE, "known-divergences.json");

const flags = {};
for (let i = 2; i < process.argv.length; i++) {
	const [, name, value] = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(process.argv[i]) || assert.fail(`unexpected argument ${process.argv[i]}`);
	flags[name] = value ?? (process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[++i] : true);
}
const wasm = flags.wasm ? path.resolve(flags.wasm) : V64_WASM;

function skip(why) {
	console.log(`SKIP v64 differential instruction tests: ${why}`);
	process.exit(0);
}
if (process.arch !== "x64" || process.platform !== "linux") skip(`the reference is the host CPU, which must be x86-64 Linux (this is ${process.platform} ${process.arch})`);
if (!fs.existsSync(wasm) || !fs.existsSync(path.join(V64_DIR, "src/main.js"))) skip(`no v64 build at ${wasm}; run \`pnpm setup:v64\` first`);
if (spawnSync("gcc", ["--version"]).error) skip("gcc is needed to build the native harness");

const { generate_slot, run_slots, MODES } = await import("./lib/run.mjs");
const { GROUPS } = await import("./lib/groups/index.mjs");
const { Guest } = await import("./lib/v64.mjs");
const { step_key_name } = await import(pathToFileURL(path.join(V64_DIR, "tools/step_profile.mjs")).href);

/** The features v64 advertises in CPUID that the host has too: what is generated */
async function common_features() {
	const guest = await Guest.boot({ jit: false, wasm });
	const [, , c1] = guest.cpuid(1), [, b7] = guest.cpuid(7), [, , c8] = guest.cpuid(0x80000001);
	await guest.close();
	const advertised = {
		SSSE3: c1 >>> 9 & 1, FMA: c1 >>> 12 & 1, "SSE4.1": c1 >>> 19 & 1, "SSE4.2": c1 >>> 20 & 1, MOVBE: c1 >>> 22 & 1, POPCNT: c1 >>> 23 & 1, PCLMULQDQ: c1 >>> 1 & 1,
		AES: c1 >>> 25 & 1, XSAVE: c1 >>> 26 & 1, AVX: c1 >>> 28 & 1, F16C: c1 >>> 29 & 1, BMI1: b7 >>> 3 & 1, AVX2: b7 >>> 5 & 1, BMI2: b7 >>> 8 & 1, LZCNT: c8 >>> 5 & 1, SHA: b7 >>> 29 & 1, ADX: b7 >>> 19 & 1,
	};
	const linux = { "SSE4.1": "sse4_1", "SSE4.2": "sse4_2", LZCNT: "abm", SHA: "sha_ni" };
	const cpuinfo = fs.readFileSync("/proc/cpuinfo", "utf8");
	const host = new Set(/^flags\s*:\s*(.*)$/m.exec(cpuinfo)[1].split(" "));
	const has = (name) => host.has(linux[name] || name.toLowerCase());
	const names = Object.keys(advertised);
	return {
		tested: names.filter((n) => advertised[n] && has(n)),
		not_advertised: names.filter((n) => !advertised[n]),
		not_on_host: names.filter((n) => advertised[n] && !has(n)),
		host: /^model name\s*:\s*(.*)$/m.exec(cpuinfo)[1],
		host_xsave: host.has("xsave") && host.has("avx"),
	};
}

// The steps the harness itself causes, per case: four REP MOVSQ, POPFQ,
// XRSTOR64, XSAVE64 and a POP to memory; and the test kernel's INT, IRETQ and OUT.
const HARNESS_STEPS = { 0x1d0100a5: 4, 0x1c00009d: 1, 0x1d3001ae: 1, 0x1d3401ae: 1, 0x1c20008f: 1 };
const KERNEL_STEPS = [0x1c0000cf, 0x1d0000cf, 0x1c0000cd, 0x1c0000e6];
function tested_steps(steps, cases) {
	const result = {};
	for (let [key, count] of steps) {
		if (KERNEL_STEPS.includes(key)) continue;
		count -= (HARNESS_STEPS[key] || 0) * cases;
		if (count > cases * 0.0005) result[step_key_name(key).replace("long64 x64page ", "")] = count;
	}
	return result;
}

/**
 * The share of tested instructions that ran in a compiled template of their
 * own, for the groups of single instructions (FWAIT is ours; REP steps count
 * elements, and control transfers leave the slot's block: not computed).
 */
const NO_SHARE = /^(strings|control|flag-use|sequence-.*)$/;
function templated_share(group, s) {
	if (NO_SHARE.test(group)) return null;
	const stepped = Object.entries(s.stepped_forms).reduce((n, [form, count]) => (form.startsWith("retry") || form === "9B" ? n : n + count), 0);
	return Math.max(0, Math.round((1 - stepped / s.cases) * 100) / 100);
}

/** One batch, reduced to what the summary needs (in a worker) */
async function run_batch({ seed, group, batch, features, slots: count = SLOTS }) {
	const available = new Set(features);
	const slots = Array.from({ length: count }, (_, n) => generate_slot(seed, group, batch, n, available));
	const started = performance.now();
	const r = await run_slots(slots, PASSES, { wasm });
	const known = { interpreter: {}, jit: {} };
	const unknown = [], unknown_by_kind = { interpreter: 0, jit: 0, "interpreter-jit": 0 };
	for (const d of r.divergences) {
		if (!d.known) { unknown.push(d); unknown_by_kind[d.kind]++; }
		else for (const id of d.known) known[d.kind][id] = (known[d.kind][id] || 0) + 1;
	}
	const diverging = { interpreter: 0, jit: 0, "interpreter-jit": 0 };
	for (const d of r.divergences) diverging[d.kind]++;
	return {
		group, batch, cases: r.cases, encodings: r.encodings, forms: [...new Set(slots.map((s) => s.name))], vectors: r.vectors, hidden: r.hidden,
		known, diverging, unknown_count: unknown.length, unknown_by_kind, unknown: unknown.slice(0, 20),
		jit: { ledger: r.modes.jit.ledger, compiled_functions: r.modes.jit.compiled, rounds: r.modes.jit.rounds, stepped: tested_steps(r.modes.jit.steps, r.cases) },
		interpreter: { ledger: r.modes.interpreter.ledger },
		ms: performance.now() - started,
	};
}
if (process.send) {
	process.on("message", async (job) => {
		try { process.send({ result: await run_batch(job) }); }
		catch (error) { process.send({ error: `${job.group}:${job.batch}: ${error.stack}` }); }
	});
	process.on("disconnect", () => process.exit(0));
	process.send({ ready: true });
	await new Promise(() => {});
}

async function run_jobs(jobs, done) {
	const count = Math.max(1, Math.min(Number(flags.jobs) || 3, jobs.length, os.availableParallelism()));
	const queue = [...jobs];
	await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
		const child = fork(fileURLToPath(import.meta.url), flags.wasm ? ["--wasm", wasm] : [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
		child.on("exit", (code, signal) => reject(new Error(`worker exited: ${code ?? signal}`)));
		child.on("message", (message) => {
			if (message.error) return reject(new Error(message.error));
			if (message.result) done(message.result);
			const job = queue.shift();
			if (job) return child.send(job);
			child.removeAllListeners("exit");
			child.disconnect();
			resolve();
		});
	})));
}

const merge = (into, from) => { for (const [k, v] of Object.entries(from)) into[k] = (into[k] || 0) + v; };
function disassemble(hex) {
	const file = path.join(BUILD_DIR, `d${process.pid}.bin`);
	fs.writeFileSync(file, Buffer.from(hex, "hex"));
	const text = spawnSync("objdump", ["-D", "-b", "binary", "-m", "i386:x86-64", "-M", "intel", "--no-show-raw-insn", file], { encoding: "utf8" }).stdout || "";
	fs.rmSync(file, { force: true });
	return text.split("\n").slice(7).map((line) => line.replace(/^\s*\w+:\s*/, "").replace(/\s+/g, " ").trim()).filter(Boolean).join("; ") || hex;
}
function print_divergence(d) {
	console.log(`  ${d.id} pass ${d.pass} ${d.kind}: ${d.bytes ? disassemble(d.bytes) : d.name}  [${d.bytes}]`);
	for (const f of d.fields.slice(0, 8)) console.log(`      ${f.field}: ${d.kind === "interpreter-jit" ? "interpreter" : "host"} ${f.expected}, v64 ${f.actual}`);
}

/** Random batches of every group; returns the summary by group */
async function campaign(seed, batches, features) {
	const groups = flags.groups ? String(flags.groups).split(",") : Object.keys(GROUPS);
	for (const g of groups) assert.ok(GROUPS[g], `no group ${g}: ${Object.keys(GROUPS).join(", ")}`);
	const jobs = [];
	for (let batch = 0; batch < batches; batch++) for (const group of groups) jobs.push({ seed, group, batch, features: features.tested });
	const summary = Object.fromEntries(groups.map((g) => [g, {
		cases: 0, encodings: 0, forms: new Set(), exceptions: {},
		interpreter: { compared: 0, diverging: 0, unknown: 0, known: {} }, jit: { compared: 0, diverging: 0, unknown: 0, known: {} }, interpreter_vs_jit: 0,
		compiled: { functions: 0, native: 0, stepped: 0, retried: 0, interpreted: 0 }, stepped_forms: {}, masked: {},
	}]));
	const unknown = [];
	const failures = [];
	let finished = 0;
	await run_jobs(jobs, (r) => {
		const s = summary[r.group];
		s.cases += r.cases;
		s.encodings += r.encodings;
		for (const f of r.forms) s.forms.add(f);
		merge(s.exceptions, r.vectors);
		for (const mode of MODES) {
			s[mode].compared += r.cases;
			s[mode].diverging += r.diverging[mode];
			merge(s[mode].known, r.known[mode]);
		}
		s.interpreter_vs_jit += r.diverging["interpreter-jit"];
		for (const mode of MODES) s[mode].unknown += r.unknown_by_kind[mode];
		merge(s.compiled, { functions: r.jit.compiled_functions, native: r.jit.ledger.native, stepped: r.jit.ledger.stepped, retried: r.jit.ledger.retried, interpreted: r.jit.ledger.interpreted });
		merge(s.stepped_forms, r.jit.stepped);
		for (const [what, count] of Object.entries(r.hidden)) {
			if (typeof count === "number") { s.masked[what] = (s.masked[what] || 0) + count; continue; }
			merge(s.masked[what] ??= {}, count);
		}
		// proof that the JIT column is not the interpreter again
		const total = Object.values(r.jit.ledger).reduce((a, b) => a + b);
		if (r.jit.compiled_functions < 1 || r.jit.ledger.native < total / 2 || r.jit.ledger.interpreted > total * 0.15) failures.push(`${r.group}:${r.batch}: too little compiled code ran: ${JSON.stringify(r.jit)}`);
		const i = r.interpreter.ledger;
		if (i.native || i.stepped || i.retried) failures.push(`${r.group}:${r.batch}: compiled code ran with the JIT disabled`);
		if (r.unknown_count) {
			failures.push(`${r.group}:${r.batch}: ${r.unknown_count} divergences outside the known list`);
			unknown.push(...r.unknown);
			for (const d of r.unknown.slice(0, 3)) print_divergence(d);
		}
		if (++finished % 25 === 0 && batches > 1) console.log(`  ${finished}/${jobs.length} batches`);
	});
	for (const [group, s] of Object.entries(summary)) {
		s.forms = s.forms.size;
		s.templated_share = templated_share(group, s);
	}
	return { summary, unknown, failures };
}

/** The minimal cases of the known list: each must still diverge, in both modes, as described */
async function check_known() {
	const repros = JSON.parse(fs.readFileSync(REPROS, "utf8")).cases;
	const failures = [];
	const ids = KNOWN.map((k) => k.id);
	assert.deepEqual(repros.map((r) => r.id).sort(), [...ids].sort(), "known-divergences.json and .mjs list different entries (run --minimise)");
	const slots = repros.map((r) => slot_of(r, [r.input], r.mask));
	const { divergences } = await run_slots(slots, 1, { wasm });
	for (const r of repros) {
		for (const mode of MODES) {
			const d = divergences.find((x) => x.id === r.id && x.kind === mode);
			if (!d) failures.push(`${r.id}: ${r.text} now agrees with the host in the ${mode}: remove the entry`);
			else if (!d.known?.includes(r.id)) { failures.push(`${r.id}: ${r.text} diverges in a new way in the ${mode}`); print_divergence(d); }
		}
	}
	for (const d of divergences.filter((x) => x.kind === "interpreter-jit")) failures.push(`${d.id}: interpreter and JIT differ`);
	return { failures, still_failing: repros.length };
}

function print_summary(summary) {
	console.log("group                cases  forms  interpreter        jit                i/j  native  templated  exceptions");
	for (const [name, s] of Object.entries(summary)) {
		const mode = (m) => `${s[m].diverging - s[m].unknown} known ${s[m].unknown ? s[m].unknown + " NEW" : ""}`.padEnd(18);
		const c = s.compiled, total = c.native + c.stepped + c.retried + c.interpreted;
		console.log(`${name.padEnd(18)} ${String(s.cases).padStart(7)} ${String(s.forms).padStart(6)}  ${mode("interpreter")} ${mode("jit")} ${String(s.interpreter_vs_jit).padStart(3)}  ${(100 * c.native / total).toFixed(0).padStart(5)}%  ${(s.templated_share === null ? "-" : (100 * s.templated_share).toFixed(0) + "%").padStart(9)}  ${Object.entries(s.exceptions).map(([v, n]) => `${v}:${n}`).join(" ")}`);
	}
}
function provenance(features) {
	const git = (...args) => spawnSync("git", ["-C", V64_DIR, ...args], { encoding: "utf8" }).stdout.trim();
	return {
		v64: { commit: git("rev-parse", "HEAD"), modified: git("status", "--porcelain", "--", "src", "gen", "Cargo.toml").split("\n").filter(Boolean), wasm_sha256: crypto.createHash("sha256").update(fs.readFileSync(wasm)).digest("hex") },
		reference: features.host, features: { tested: features.tested, not_advertised_by_v64: features.not_advertised, advertised_but_not_on_host: features.not_on_host },
		node: process.version, date: new Date().toISOString().slice(0, 10),
	};
}

build_harness();
const features = await common_features();
if (!features.host_xsave) skip("the harness needs a host CPU with XSAVE and AVX");
const about = provenance(features);
console.log(`v64 ${about.v64.commit.slice(0, 12)}, v86.wasm ${about.v64.wasm_sha256.slice(0, 16)}; reference: ${features.host}`);
if (about.v64.commit !== V64_COMMIT || about.v64.modified.length) console.log(`NOTE: not the clean pin ${V64_COMMIT.slice(0, 12)} (${about.v64.modified.length} modified files): the known list describes the pin`);
const started = performance.now();

if (flags.case) {
	const [group, batch, slot] = String(flags.case).split(":");
	const seed = Number(flags.seed ?? GATE_SEED), available = new Set(features.tested);
	const slots = Array.from({ length: Number(slot) + 1 }, (_, n) => generate_slot(seed, group, Number(batch), n, available));
	const { divergences } = await run_slots(slots, PASSES, { wasm });
	const wanted = divergences.filter((d) => d.slot === Number(slot) && (flags.pass === undefined || d.pass === Number(flags.pass)));
	console.log(`${slots.at(-1).name}: ${disassemble(Buffer.from(slots.at(-1).bytes).toString("hex"))}`);
	for (const d of wanted) { print_divergence(d); console.log("      known:", d.known, " input:", JSON.stringify(describe_input(Buffer.from(d.input, "base64")))); }
	if (!wanted.length) console.log("no divergence");
	process.exit(0);
}

if (flags.minimise) {
	const available = new Set(features.tested), cases = [];
	for (const entry of KNOWN) {
		let found = null;
		if (entry.repro) {                                                    // too rare to find at random
			const { divergences } = await run_slots([slot_of({ ...entry.repro, id: entry.id }, [entry.repro.input], X87_CC)], 1, { wasm });
			const d = divergences.find((x) => x.kind === "interpreter" && x.known?.includes(entry.id));
			if (d) found = { id: entry.id, ...entry.repro, text: disassemble(d.bytes), differs: d.fields, mask: X87_CC };
		}
		for (let batch = 0; batch < 12 && !found; batch++) {
			const slots = Array.from({ length: SLOTS }, (_, n) => generate_slot(GATE_SEED, entry.group, batch, n, available));
			const { divergences } = await run_slots(slots, PASSES, { wasm, modes: ["interpreter"] });
			const only = divergences.filter((d) => d.known?.length === 1 && d.known[0] === entry.id);
			// (some only ever happen together with another entry)
			const mixed = batch < 3 ? [] : divergences.filter((x) => x.known?.includes(entry.id));
			for (const d of [...only.slice(0, 6), ...mixed.slice(0, 6)]) {
				const same = (x) => x.known?.includes(entry.id) && x.known.length <= d.known.length;
				const template = { id: entry.id, name: d.name, bytes: d.bytes };
				const slot_mask = slots[d.slot].mask;
				const mask = typeof slot_mask === "function" ? slot_mask(record_like(d)) : slot_mask;
				const plain_mask = mask && !mask.estimate && !mask.nan ? { ...mask, x87_ulps: undefined } : undefined;
				const fails = async (inputs) => {
					const run = await run_slots([slot_of(template, inputs, plain_mask)], inputs.length, { wasm, modes: ["interpreter"] });
					return inputs.map((_, pass) => run.divergences.some((x) => x.pass === pass && same(x)));
				};
				const start = describe_input(Buffer.from(d.input, "base64"));
				if (!(await fails([start]))[0]) continue;                     // depends on its address or is mixed
				const input = await minimise(start, fails);
				const { divergences: final } = await run_slots([slot_of(template, [input], plain_mask)], 1, { wasm });
				found = { ...template, text: disassemble(d.bytes), input, differs: final.find((x) => x.kind === "interpreter").fields, mask: plain_mask };
				break;
			}
		}
		if (!found) { console.log(`${entry.id}: no single case found`); process.exitCode = 1; continue; }
		console.log(`${entry.id}: ${found.text}  ${JSON.stringify(found.input)}  ${found.differs.map((f) => `${f.field} ${f.expected} -> ${f.actual}`).join(", ")}`);
		cases.push(found);
	}
	fs.writeFileSync(REPROS, JSON.stringify({ about: "One instruction and one input for each entry of known-divergences.mjs (run.mjs --minimise). Fields not listed have the defaults of lib/cases.mjs. differs: host, then v64.", v64: V64_COMMIT, cases }, null, "\t") + "\n");
	process.exit();
}
function record_like(d) {
	const bytes = Buffer.from(d.input, "base64"), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
	return { bytes, view, gpr: (n) => view.getBigUint64(n * 8, true), fcw: view.getUint16(192, true) };
}

if (flags.fuzz) {
	const seed = Number(flags.seed ?? 1), groups = flags.groups ? String(flags.groups).split(",").length : Object.keys(GROUPS).length;
	const batches = Math.max(1, Math.ceil(Number(flags.count ?? 500_000) / (groups * SLOTS * PASSES)));
	const { summary, unknown, failures } = await campaign(seed, batches, features);
	print_summary(summary);
	const cases = Object.values(summary).reduce((a, s) => a + s.cases, 0);
	const out = { kind: "fuzz", seed, ...about, cases, seconds: Math.round((performance.now() - started) / 1000), groups: summary, unknown: unknown.slice(0, 200) };
	if (flags.out) fs.writeFileSync(flags.out, JSON.stringify(out, null, "\t") + "\n");
	console.log(`${failures.length ? "FAIL" : "PASS"}: seed ${seed}, ${cases} cases in each mode, ${Object.values(summary).reduce((n, s) => n + s.interpreter.unknown + s.jit.unknown, 0)} new divergences, ${out.seconds} s`);
	for (const f of failures.slice(0, 40)) console.log("  " + f);
	process.exit(failures.length ? 1 : 0);
}

const test = await self_test({ wasm });
console.log(`self-test: ${test.caught}/${test.injected} injected faults caught, ${test.quiet} masked changes ignored`);
const known = await check_known();
console.log(`known divergences: ${known.still_failing} minimal cases replayed`);
const { summary, failures } = await campaign(GATE_SEED, 1, features);
print_summary(summary);
failures.unshift(...known.failures, ...test.failures);
const cases = Object.values(summary).reduce((a, s) => a + s.cases, 0), seconds = Math.round((performance.now() - started) / 1000);
if (flags.write) fs.writeFileSync(path.join(HERE, "results/gate.json"), JSON.stringify({ kind: "gate", seed: GATE_SEED, ...about, cases, seconds, self_test: { injected: test.injected, caught: test.caught }, known_divergences: known.still_failing, groups: summary }, null, "\t") + "\n");
for (const f of failures) console.log("FAIL " + f);
console.log(`${failures.length ? "FAIL" : "PASS"}: ${cases} cases in each mode, ${KNOWN.length} known divergences, ${seconds} s`);
process.exit(failures.length ? 1 : 0);
