// Builds the harness and the guest images, and runs batches on the host CPU.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BUILD_DIR, HERE, L } from "./layout.mjs";

function run(command, args) {
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.status ?? result.signal}\n${result.stderr}`);
	return result.stdout;
}

const OUT = (name) => path.join(BUILD_DIR, name);

/** Compile everything whose source is newer than its output */
export function build_harness() {
	fs.mkdirSync(BUILD_DIR, { recursive: true });
	const source = (name) => path.join(HERE, name);
	const time = (file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0);
	const sources = ["native/layout.h", "native/common.S", "native/harness.c", "guest/kernel.S"].map(source);
	const newest = Math.max(...sources.map(time));
	if (["harness", "common.bin", "kernel.bin"].every((f) => time(OUT(f)) > newest)) return;
	run("gcc", ["-O2", "-Wall", "-Wextra", "-o", OUT("harness"), source("native/harness.c")]);
	for (const [name, file, base, entry] of [
		["common", "native/common.S", L.COMMON_BASE, "common_start"],
		["kernel", "guest/kernel.S", 0x100000, "start"],
	]) {
		run("gcc", ["-c", "-o", OUT(name + ".o"), source(file)]);
		run("ld", ["-Ttext=0x" + base.toString(16), "-e", entry, "--oformat", "binary", "-o", OUT(name + ".bin"), OUT(name + ".o")]);
	}
}

export const common_image = () => fs.readFileSync(OUT("common.bin"));
export const kernel_image = () => fs.readFileSync(OUT("kernel.bin"));

/** The output records of `batch` on this machine's CPU, and its window pages */
export function run_native(batch) {
	const name = OUT(`batch-${process.pid}`);
	const header = Buffer.alloc(16);
	[0x46464944, batch.slots, batch.passes, batch.code.length].forEach((v, i) => header.writeUInt32LE(v, i * 4));
	try {
		fs.writeFileSync(name + ".in", Buffer.concat([header, batch.code, batch.input]));
		run(OUT("harness"), [OUT("common.bin"), name + ".in", name + ".out"]);
		const result = fs.readFileSync(name + ".out");
		return { output: result.subarray(0, batch.input.length), window: result.subarray(batch.input.length) };
	} finally {
		fs.rmSync(name + ".in", { force: true });
		fs.rmSync(name + ".out", { force: true });
	}
}
