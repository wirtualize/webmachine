#!/usr/bin/env node
/**
 * Verify that the publishable packages contain what their manifests promise.
 *
 *   node scripts/check-packages.mjs
 *
 * Packs each package into a temp directory and inspects the tarball. This is
 * not a publish step: it catches missing dist files, accidentally included
 * sources or node_modules, and broken bin paths before a release.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "wm-pack-"));
const packages = [
	{ name: "@wirtualize/webmachine", entry: "package/dist/index.js" },
	{ name: "@wirtualize/webmachine-v64", entry: "package/dist/index.js" },
	{ name: "@wirtualize/webmachine-runtime", entry: "package/dist/index.js" },
	{ name: "@wirtualize/webmachine-cli", entry: "package/dist/cli.js" },
];

let failed = false;
try {
	for (const pkg of packages) {
		try {
			execFileSync("pnpm", ["--filter", pkg.name, "pack", "--pack-destination", dir], {
				cwd: root,
				stdio: "pipe",
			});
		} catch (error) {
			console.error(`FAIL ${pkg.name}: pnpm pack failed\n${error.stderr?.toString() ?? error.message}`);
			failed = true;
			continue;
		}
		const tarball = execFileSync("bash", ["-c", `ls -1t ${JSON.stringify(dir)}/*.tgz | head -1`], {
			encoding: "utf8",
		}).trim();
		const entries = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n").filter(Boolean);
		const problems = [];
		if (!entries.includes(pkg.entry)) problems.push(`missing ${pkg.entry}`);
		if (!entries.includes("package/package.json")) problems.push("missing package.json");
		if (entries.some((entry) => entry.startsWith("package/src/"))) problems.push("source files are published");
		if (entries.some((entry) => entry.startsWith("package/node_modules/"))) problems.push("node_modules is published");
		if (entries.some((entry) => entry.includes(".cache/"))) problems.push("cache is published");
		const size = (await stat(tarball)).size;
		if (size > 8 * 1024 * 1024) problems.push(`tarball is ${(size / 1048576).toFixed(1)} MiB`);
		if (problems.length) {
			failed = true;
			console.error(`FAIL ${pkg.name}: ${problems.join("; ")}`);
		} else {
			console.log(`ok   ${pkg.name}: ${entries.length} entries, ${(size / 1024).toFixed(0)} KiB`);
		}
	}
} finally {
	await rm(dir, { recursive: true, force: true });
}

if (failed) process.exitCode = 1;
