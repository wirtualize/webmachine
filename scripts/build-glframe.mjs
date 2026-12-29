#!/usr/bin/env node
/**
 * Build the guest-side aarch64 GL probes used by `pnpm test:gl`.
 *
 *   node scripts/build-glframe.mjs [--force]
 *
 * `glframe` renders offscreen and reads its frame back; `glscanout` puts a
 * static frame on the guest's KMS scanout and saves its own readback as the
 * reference for the page's canvas. The output binaries are gitignored.
 *
 * A compiler is optional: without one the Playwright gate still verifies the
 * virgl renderer string with eglinfo and an unmodified KMS client, and says
 * that the probes were not built. It never fakes a frame result.
 */
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const force = process.argv.includes("--force");

const compilers = [
	{ name: "zig", command: "zig", args: ["cc", "-target", "aarch64-linux-gnu"] },
	{
		name: "mise zig@0.16.0",
		command: "mise",
		args: ["exec", "zig@0.16.0", "--", "zig", "cc", "-target", "aarch64-linux-gnu"],
	},
	{ name: "aarch64-linux-gnu-gcc", command: "aarch64-linux-gnu-gcc", args: [] },
];

function build(name) {
	const source = join(root, `tests/guest-gl/${name}.c`);
	const output = join(root, `tests/guest-gl/${name}`);
	if (!force && existsSync(output) && statSync(output).mtimeMs >= statSync(source).mtimeMs) {
		console.log(`${name} already built: ${output}`);
		return true;
	}
	for (const compiler of compilers) {
		try {
			execFileSync(compiler.command, [...compiler.args, "-O2", "-o", output, source, "-ldl"], { cwd: root, stdio: "pipe" });
			console.log(`built ${output} with ${compiler.name}`);
			return true;
		} catch (error) {
			const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
			console.warn(`${name}: ${compiler.name} did not work: ${reason}`);
		}
	}
	return false;
}

const built = ["glframe", "glscanout"].map(build);
if (built.includes(false)) {
	console.warn(
		"GL probes not built (no aarch64 C compiler: zig or aarch64-linux-gnu-gcc). " +
			"The GL gate will skip the comparisons that need them and say so.",
	);
}
