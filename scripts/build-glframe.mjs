#!/usr/bin/env node
/**
 * Build the guest-side aarch64 GL frame probe used by `pnpm test:gl`.
 *
 *   node scripts/build-glframe.mjs [--force]
 *
 * The probe is `tests/guest-gl/glframe.c`; the output binary is gitignored.
 * A compiler is optional: without one the Playwright gate still verifies the
 * virgl renderer string with eglinfo, and says that the frame probe was not
 * built. It never fakes a frame result.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = join(root, "tests/guest-gl/glframe.c");
const output = join(root, "tests/guest-gl/glframe");
const force = process.argv.includes("--force");

if (!force && existsSync(output) && statSync(output).mtimeMs >= statSync(source).mtimeMs) {
	console.log(`glframe already built: ${output}`);
	process.exit(0);
}

mkdirSync(dirname(output), { recursive: true });

const candidates = [
	{ name: "zig", command: "zig", args: ["cc", "-target", "aarch64-linux-gnu", "-O2", "-o", output, source, "-ldl"] },
	{
		name: "mise zig@0.16.0",
		command: "mise",
		args: ["exec", "zig@0.16.0", "--", "zig", "cc", "-target", "aarch64-linux-gnu", "-O2", "-o", output, source, "-ldl"],
	},
	{
		name: "aarch64-linux-gnu-gcc",
		command: "aarch64-linux-gnu-gcc",
		args: ["-O2", "-o", output, source, "-ldl"],
	},
];

for (const candidate of candidates) {
	try {
		execFileSync(candidate.command, candidate.args, { cwd: root, stdio: "pipe" });
		console.log(`built ${output} with ${candidate.name}`);
		process.exit(0);
	} catch (error) {
		const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
		console.warn(`glframe: ${candidate.name} did not work: ${reason}`);
	}
}

console.warn(
	"glframe not built (no aarch64 C compiler: zig or aarch64-linux-gnu-gcc). " +
		"The GL gate will assert the renderer string with eglinfo and skip the frame readback.",
);
