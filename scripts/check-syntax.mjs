#!/usr/bin/env node
/**
 * Parse-check the repository's plain ESM scripts with Node's own parser.
 *
 *   node scripts/check-syntax.mjs
 *
 * `pnpm typecheck` covers TypeScript and `pnpm build` covers the app bundles,
 * but the .mjs files under scripts, tests/bench, experiments and package
 * harnesses are only loaded when someone runs them. A merge can leave a
 * duplicated bracket there while every test stays green; this catches that
 * class of breakage. It never executes the scripts.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const targets = ["scripts", "tests/bench", "tests/x86-diff", "experiments", "packages"];

function collect(directory) {
	const files = [];
	let entries;
	try {
		entries = readdirSync(directory);
	} catch {
		return files;
	}
	for (const entry of entries) {
		if (entry === "node_modules" || entry.startsWith(".")) continue;
		const path = join(directory, entry);
		const info = statSync(path);
		if (info.isDirectory()) {
			// Experiments cache pinned source and builds; only parse our files.
			if (entry === "cache" || entry === "dist") continue;
			files.push(...collect(path));
		} else if (entry.endsWith(".mjs")) {
			files.push(path);
		}
	}
	return files;
}

const files = targets
	.flatMap((target) => collect(join(root, target)))
	.sort();

let failed = 0;
for (const file of files) {
	try {
		execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
	} catch (error) {
		failed++;
		const stderr = error.stderr?.toString().trim() ?? String(error);
		console.error(`FAIL ${relative(root, file)}\n${stderr}\n`);
	}
}

if (failed > 0) {
	console.error(`${failed} of ${files.length} scripts do not parse`);
	process.exit(1);
}
console.log(`ok   ${files.length} scripts parse`);
