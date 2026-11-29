#!/usr/bin/env node
/**
 * Clean-room install proof for the published packages.
 *
 *   node scripts/check-install.mjs [--keep]
 *
 * Packs the four publishable packages, extracts the tarballs into an empty
 * temp project, and materialises their only external dependency (`unkernel`)
 * from the local install/store. No registry request is made, so this runs
 * offline on a machine that already has `pnpm install` done.
 *
 * It then imports the SDK and runtime from that project, runs the installed
 * `wm` binary, and fails if an entry point is missing, a version is out of
 * lockstep, or a `workspace:` dependency leaked into a tarball.
 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, chmod, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const keep = process.argv.includes("--keep");
const temp = await mkdtemp(join(tmpdir(), "wm-install-"));
const project = join(temp, "project");
const nodeModules = join(project, "node_modules");
const require = createRequire(join(root, "package.json"));

const packages = [
	{ name: "@wirtualize/webmachine", dir: "core" },
	{ name: "@wirtualize/webmachine-v64", dir: "v64" },
	{ name: "@wirtualize/webmachine-runtime", dir: "runtime" },
	{ name: "@wirtualize/webmachine-cli", dir: "cli" },
];
const source = Object.fromEntries(
	await Promise.all(
		packages.map(async (pkg) => [
			pkg.name,
			JSON.parse(await readFile(join(root, "packages", pkg.dir, "package.json"), "utf8")),
		]),
	),
);
const versions = new Set(Object.values(source).map((manifest) => manifest.version));
const installed = new Set(packages.map((pkg) => pkg.name));

function run(command, args, options = {}) {
	return execFileSync(command, args, { cwd: project, encoding: "utf8", ...options }).trim();
}

function ok(message) {
	console.log(`ok   ${message}`);
}

function fail(message) {
	throw new Error(message);
}

async function copyDependency(name) {
	if (installed.has(name)) return;
	let manifestPath;
	try {
		manifestPath = require.resolve(`${name}/package.json`);
	} catch {
		const entry = require.resolve(name);
		let directory = dirname(entry);
		for (;;) {
			try {
				const candidate = join(directory, "package.json");
				JSON.parse(await readFile(candidate, "utf8"));
				manifestPath = candidate;
				break;
			} catch {
				const parent = dirname(directory);
				if (parent === directory) fail(`cannot resolve a package.json for ${name}`);
				directory = parent;
			}
		}
	}
	const from = dirname(manifestPath);
	const to = join(nodeModules, name);
	await cp(from, to, {
		recursive: true,
		dereference: true,
		filter: (path) => !path.slice(from.length + 1).split(sep).includes("node_modules"),
	});
	installed.add(name);
	const manifest = JSON.parse(await readFile(join(to, "package.json"), "utf8"));
	for (const dependency of Object.keys(manifest.dependencies ?? {})) {
		await copyDependency(dependency);
	}
	ok(`copied local dependency ${name}@${manifest.version} (offline)`);
}

function collectExportFiles(exportsField) {
	if (typeof exportsField === "string") return [exportsField];
	if (!exportsField || typeof exportsField !== "object") return [];
	return Object.values(exportsField).flatMap(collectExportFiles);
}

try {
	await mkdir(nodeModules, { recursive: true });
	await writeFile(
		join(project, "package.json"),
		JSON.stringify({ name: "wm-cleanroom", private: true, type: "module" }, null, "\t") + "\n",
	);

	if (versions.size !== 1) fail(`workspace versions are not in lockstep: ${[...versions].join(", ")}`);
	ok(`workspace versions in lockstep: ${[...versions][0]}`);

	const tarballs = [];
	for (const { name } of packages) {
		const manifest = source[name];
		const expected = `${name.replace("@", "").replace("/", "-")}-${manifest.version}.tgz`;
		execFileSync("pnpm", ["--filter", name, "pack", "--pack-destination", temp], {
			cwd: root,
			stdio: "pipe",
		});
		const tarball = join(temp, expected);
		const size = (await stat(tarball)).size;
		tarballs.push({ name, tarball, size });
		ok(`packed ${name}@${manifest.version}: ${(size / 1024).toFixed(1)} KiB`);
	}

	for (const { name, tarball } of tarballs) {
		const target = join(nodeModules, name);
		await mkdir(target, { recursive: true });
		execFileSync("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"]);
		const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
		if (JSON.stringify(manifest.dependencies ?? {}).includes("workspace:")) {
			fail(`${name}: workspace: dependency leaked into the tarball`);
		}
		for (const file of collectExportFiles(manifest.exports)) {
			await stat(join(target, file)).catch(() => fail(`${name}: export ${file} is missing from the tarball`));
		}
		if (manifest.bin) {
			for (const [binName, binPath] of Object.entries(manifest.bin)) {
				const bin = join(target, binPath);
				await stat(bin).catch(() => fail(`${name}: bin ${binName} -> ${binPath} is missing`));
				const binDir = join(nodeModules, ".bin");
				await mkdir(binDir, { recursive: true });
				const link = join(binDir, binName);
				await rm(link, { force: true });
				await symlink(relative(binDir, bin), link);
				await chmod(bin, 0o755);
			}
		}
		await stat(join(target, "README.md")).catch(() => fail(`${name}: README.md is missing`));
		await stat(join(target, "LICENSE")).catch(() => fail(`${name}: LICENSE is missing`));
		ok(`installed ${name}@${manifest.version} from tarball`);
	}

	// The only non-workspace runtime dependency is the pinned Unkernel kernel
	// bundle. Copy it from this checkout (pnpm's store) instead of the registry.
	await copyDependency("unkernel");
	for (const { name } of packages) {
		const manifest = JSON.parse(await readFile(join(nodeModules, name, "package.json"), "utf8"));
		for (const [dependency, spec] of Object.entries(manifest.dependencies ?? {})) {
			const target = join(nodeModules, dependency);
			let dependencyManifest;
			try {
				dependencyManifest = JSON.parse(await readFile(join(target, "package.json"), "utf8"));
			} catch {
				fail(`${name}: dependency ${dependency}@${spec} is not installed (workspace: leak?)`);
			}
			if (/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(spec) && dependencyManifest.version !== spec) {
				fail(`${name}: dependency ${dependency}@${spec} resolved to ${dependencyManifest.version}`);
			}
			ok(`resolved ${name} -> ${dependency}@${dependencyManifest.version}`);
		}
	}

	const sdk = JSON.parse(run(process.execPath, [
		"--input-type=module",
		"-e",
		`import * as sdk from "@wirtualize/webmachine";
const entry = import.meta.resolve("@wirtualize/webmachine");
if (typeof sdk.WebMachine?.boot !== "function") throw new Error("WebMachine.boot is missing");
if (typeof sdk.createWmiManifest !== "function") throw new Error("image API is missing");
console.log(JSON.stringify({ version: sdk.VERSION, entry }));`,
	]));
	ok(`import @wirtualize/webmachine: v${sdk.version} -> ${sdk.entry}`);

	const runtime = JSON.parse(run(process.execPath, [
		"--input-type=module",
		"-e",
		`import * as runtime from "@wirtualize/webmachine-runtime";
import * as sdk from "@wirtualize/webmachine";
import * as v64 from "@wirtualize/webmachine-v64";
if (typeof runtime.bootMachine !== "function") throw new Error("bootMachine is missing");
if (typeof runtime.fromUnkernel !== "function") throw new Error("fromUnkernel is missing");
if (typeof runtime.fromV64 !== "function") throw new Error("fromV64 is missing");
if (typeof sdk.WebMachine !== "function") throw new Error("Unkernel backend entry is missing");
if (typeof v64.V64Machine !== "function") throw new Error("v64 backend entry is missing");
console.log(JSON.stringify({
  runtime: import.meta.resolve("@wirtualize/webmachine-runtime"),
  unkernel: import.meta.resolve("@wirtualize/webmachine"),
  v64: import.meta.resolve("@wirtualize/webmachine-v64"),
}));`,
	]));
	ok(`import runtime -> ${runtime.runtime}`);
	ok(`runtime backend @wirtualize/webmachine -> ${runtime.unkernel}`);
	ok(`runtime backend @wirtualize/webmachine-v64 -> ${runtime.v64}`);
	const wmVersion = run(process.execPath, [join(nodeModules, ".bin", "wm"), "--version"]);
	if (wmVersion !== [...versions][0]) fail(`wm --version printed ${wmVersion}, expected ${[...versions][0]}`);
	ok(`node node_modules/.bin/wm --version -> ${wmVersion}`);

	const total = tarballs.reduce((sum, tarball) => sum + tarball.size, 0);
	console.log(
		`\nclean-room install passed offline: ${tarballs.length} tarballs, ` +
			`${(total / 1024).toFixed(1)} KiB packed, no registry access`,
	);
	if (keep) console.log(`kept ${project}`);
} catch (error) {
	console.error(`FAIL clean-room install: ${error.message}`);
	if (keep) console.error(`kept ${project}`);
	process.exitCode = 1;
} finally {
	if (!keep) await rm(temp, { recursive: true, force: true });
}
