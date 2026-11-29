#!/usr/bin/env node
/**
 * Verify and report what the publishable packages actually contain.
 *
 *   node scripts/check-packages.mjs
 *
 * Packs each package into a temp directory, inspects the tarball and prints a
 * small size/entry report. This is not a publish step: it catches missing dist
 * files or LICENSE/README text, accidentally included sources or node_modules,
 * and broken bin paths before a release. `scripts/check-install.mjs` then
 * installs the same tarballs into a clean temp project.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(tmpdir(), "wm-pack-"));
const packages = [
	{
		name: "@wirtualize/webmachine",
		entry: "package/dist/index.js",
		license: true,
		readme: true,
	},
	{
		name: "@wirtualize/webmachine-v64",
		entry: "package/dist/index.js",
		license: true,
		readme: true,
	},
	{
		name: "@wirtualize/webmachine-runtime",
		entry: "package/dist/index.js",
		license: true,
		readme: true,
	},
	{
		name: "@wirtualize/webmachine-cli",
		entry: "package/dist/cli.js",
		bin: "package/dist/cli.js",
		license: true,
		readme: true,
	},
];

function formatSize(bytes) {
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
	return `${(bytes / 1024).toFixed(1)} KiB`;
}

async function unpackedFiles(tarball, index) {
	const target = join(dir, "unpacked", String(index));
	await mkdir(target, { recursive: true });
	execFileSync("tar", ["-xzf", tarball, "-C", target, "--strip-components=1"]);
	const dirents = await readdir(target, { recursive: true, withFileTypes: true });
	const files = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const path = join(dirent.parentPath ?? target, dirent.name);
		files.push({
			path: relative(target, path).replaceAll("\\", "/"),
			size: (await stat(path)).size,
		});
	}
	return files;
}

let failed = false;
let totalPacked = 0;
let totalUnpacked = 0;
let totalEntries = 0;
try {
	for (const [index, pkg] of packages.entries()) {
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
		const manifest = JSON.parse(
			execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }),
		);
		const files = await unpackedFiles(tarball, index);
		const unpacked = files.reduce((sum, file) => sum + file.size, 0);
		const problems = [];
		if (!entries.includes(pkg.entry)) problems.push(`missing ${pkg.entry}`);
		if (!entries.includes("package/package.json")) problems.push("missing package.json");
		if (pkg.bin && !entries.includes(pkg.bin)) problems.push(`missing bin ${pkg.bin}`);
		if (pkg.license && !entries.includes("package/LICENSE")) problems.push("missing LICENSE");
		if (pkg.readme && !entries.includes("package/README.md")) problems.push("missing README.md");
		if (entries.some((entry) => entry.startsWith("package/src/"))) problems.push("source files are published");
		if (entries.some((entry) => entry.startsWith("package/node_modules/"))) problems.push("node_modules is published");
		if (entries.some((entry) => entry.includes(".cache/"))) problems.push("cache is published");
		if (entries.some((entry) => entry.startsWith("package/test/"))) problems.push("tests are published");
		if (!manifest.engines?.node) problems.push("missing engines.node");
		if (manifest.publishConfig?.access !== "public") problems.push("publishConfig.access is not public");
		if (manifest.license !== "MIT") problems.push("license is not MIT");
		if (!manifest.repository?.url?.endsWith("github.com/wirtualize/webmachine.git")) {
			problems.push("repository.url is not the WebMachine repository");
		}
		if (!manifest.homepage?.startsWith("https://github.com/wirtualize/webmachine")) {
			problems.push("homepage is not the WebMachine repository");
		}
		if (!manifest.bugs?.url?.startsWith("https://github.com/wirtualize/webmachine/issues")) {
			problems.push("bugs.url is not the WebMachine issue tracker");
		}
		if (JSON.stringify(manifest.dependencies ?? {}).includes("workspace:")) {
			problems.push("workspace: dependency leaked into the tarball");
		}
		const size = (await stat(tarball)).size;
		if (size > 8 * 1024 * 1024) problems.push(`tarball is ${(size / 1048576).toFixed(1)} MiB`);
		if (problems.length) {
			failed = true;
			console.error(`FAIL ${pkg.name}: ${problems.join("; ")}`);
		} else {
			totalPacked += size;
			totalUnpacked += unpacked;
			totalEntries += files.length;
			const largest = files
				.toSorted((a, b) => b.size - a.size)
				.slice(0, 3)
				.map((file) => `${file.path} ${formatSize(file.size)}`)
				.join(", ");
			console.log(
				`ok   ${pkg.name}@${manifest.version}: ${formatSize(size)} packed, ` +
					`${formatSize(unpacked)} unpacked, ${files.length} entries`,
			);
			console.log(`     largest: ${largest}`);
		}
	}
	if (!failed) {
		console.log(
			`\ntotal: ${formatSize(totalPacked)} packed, ${formatSize(totalUnpacked)} unpacked, ` +
				`${totalEntries} files across ${packages.length} packages`,
		);
	}
} finally {
	await rm(dir, { recursive: true, force: true });
}

if (failed) process.exitCode = 1;
