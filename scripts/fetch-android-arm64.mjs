#!/usr/bin/env node
/**
 * Stage a small Android aarch64 userspace bundle for the optional
 * `pnpm test:android-userspace` gate.
 *
 * The bundle is not committed. It combines:
 *   - the official Termux bootstrap (bionic-linked NDK binaries: bash,
 *     coreutils, dpkg, apt, ...),
 *   - Termux's `aosp-libs` package (Android 9 bionic linker64, libc, libm,
 *     libdl, liblog, ...), and
 *   - Termux's `aosp-utils` package (AOSP toybox and mksh).
 *
 * Termux's bootstrap deliberately does not ship libc/linker64; the Termux app
 * gets them from its `aosp-libs` package under $PREFIX/opt/aosp. We assemble
 * the same layout at $PREFIX/opt/aosp so the guest can mount it at /system.
 *
 * Everything lands in experiments/android-arm64/.cache/ (gitignored). URLs,
 * sizes and SHA-256 digests are pinned below and checked after download.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "experiments/android-arm64/.cache");
const prefixDir = join(cacheDir, "prefix");
const manifestPath = join(cacheDir, "manifest.json");
const force = process.argv.includes("--force");

const BOOTSTRAP = {
	name: "bootstrap-aarch64.zip",
	url: "https://github.com/termux/termux-packages/releases/download/bootstrap-2026.11.29-r1%2Bapt.android-7/bootstrap-aarch64.zip",
	bytes: 33095803,
	sha256: "a8f258ab7f34d004c58d82c816040c8829e274ca1d22bcb2dec4b0beaade5be1",
	kind: "bootstrap",
};

const PACKAGES = [
	{
		name: "aosp-libs_9.0.0-r76-5_aarch64.deb",
		url: "https://packages-cf.termux.dev/apt/termux-main/pool/main/a/aosp-libs/aosp-libs_9.0.0-r76-5_aarch64.deb",
		bytes: 9738936,
		sha256: "6370bfb9d02ff2d61a67e5384fb3d30707ba967bc0f871b5afc9ad8a0ea9b3ed",
		kind: "aosp-libs",
	},
	{
		name: "aosp-utils_9.0.0-r76-5_aarch64.deb",
		url: "https://packages-cf.termux.dev/apt/termux-main/pool/main/a/aosp-utils/aosp-utils_9.0.0-r76-5_aarch64.deb",
		bytes: 336552,
		sha256: "ecafb475cadc015f4fe5eefb7796193ea6ab7c50a1a647ae8ba868df434b73d5",
		kind: "aosp-utils",
	},
	{
		name: "libandroid-stub_30-4_aarch64.deb",
		url: "https://packages-cf.termux.dev/apt/termux-main/pool/main/liba/libandroid-stub/libandroid-stub_30-4_aarch64.deb",
		bytes: 27368,
		sha256: "fc4be1b4b3ec9ccc190268c3fcdb2b56703231372f3e7d00984a55f835d4ee9f",
		kind: "libandroid-stub",
	},
];

function digest(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function haveTool(name) {
	try {
		execFileSync("sh", ["-c", `command -v ${name}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

async function download(pinned) {
	const dest = join(cacheDir, pinned.name);
	if (existsSync(dest)) {
		const bytes = await readFile(dest);
		if (bytes.byteLength === pinned.bytes && digest(bytes) === pinned.sha256) {
			console.log(`[android-bundle] cached ${pinned.name}`);
			return dest;
		}
		console.warn(`[android-bundle] cached ${pinned.name} is wrong; downloading again`);
		rmSync(dest);
	}
	console.log(`[android-bundle] downloading ${pinned.name} (${pinned.bytes} bytes)`);
	const response = await fetch(pinned.url, { redirect: "follow" });
	if (response.status === 404) {
		throw new Error(
			`${pinned.url}: HTTP 404. Termux deletes a package file when it publishes a rebuild; ` +
				"pin the current version, size and SHA-256 from dists/stable/main/binary-aarch64/Packages",
		);
	}
	if (!response.ok) throw new Error(`${pinned.url}: HTTP ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.byteLength !== pinned.bytes) {
		throw new Error(`${pinned.name}: got ${bytes.byteLength} bytes, expected ${pinned.bytes}`);
	}
	const actual = digest(bytes);
	if (actual !== pinned.sha256) {
		throw new Error(`${pinned.name}: sha256 ${actual}, expected ${pinned.sha256}`);
	}
	writeFileSync(dest, bytes);
	return dest;
}

function run(command, args, options = {}) {
	execFileSync(command, args, { stdio: "inherit", ...options });
}

/** Extract a .deb's data.tar.* into `dest` and return its path. */
async function extractDeb(debPath, dest) {
	const tmp = await mkdtemp(join(tmpdir(), "wm-android-deb-"));
	run("ar", ["x", debPath], { cwd: tmp });
	const members = readdirSync(tmp);
	const data = members.find((name) => name.startsWith("data.tar."));
	if (!data) throw new Error(`${debPath}: no data.tar.* member`);
	run("tar", ["xf", data, "-C", dest], { cwd: tmp });
	rmSync(tmp, { recursive: true, force: true });
}

async function prepare() {
	if (!haveTool("unzip")) throw new Error("unzip is required (apt install unzip)");
	if (!haveTool("ar")) throw new Error("ar (binutils) is required");
	if (!haveTool("tar")) throw new Error("tar is required");

	mkdirSync(cacheDir, { recursive: true });
	const bootstrapPath = await download(BOOTSTRAP);
	const packagePaths = [];
	for (const pkg of PACKAGES) packagePaths.push(await download(pkg));

	if (existsSync(manifestPath) && !force) {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (existsSync(join(prefixDir, "bin/bash")) && existsSync(join(prefixDir, "opt/aosp/bin/linker64"))) {
			console.log(`[android-bundle] already prepared: ${prefixDir}`);
			console.log(`[android-bundle] manifest: ${manifestPath}`);
			return;
		}
		console.warn("[android-bundle] manifest exists but the prefix is incomplete; rebuilding");
	}

	rmSync(prefixDir, { recursive: true, force: true });
	mkdirSync(prefixDir, { recursive: true });
	console.log(`[android-bundle] extracting ${BOOTSTRAP.name}`);
	run("unzip", ["-q", bootstrapPath, "-d", prefixDir]);

	// Termux keeps symlinks in SYMLINKS.txt with the destination on the left
	// of a U+2190 arrow, e.g. "coreutils←./bin/ls".
	const symlinks = join(prefixDir, "SYMLINKS.txt");
	if (existsSync(symlinks)) {
		for (const line of readFileSync(symlinks, "utf8").split("\n")) {
			if (!line.trim()) continue;
			const [dest, link] = line.split("←");
			if (!dest || !link) continue;
			const target = join(prefixDir, link);
			rmSync(target, { force: true });
			mkdirSync(dirname(target), { recursive: true });
			execFileSync("ln", ["-s", dest, target]);
		}
		rmSync(symlinks);
	}

	const tmp = await mkdtemp(join(tmpdir(), "wm-android-debs-"));
	try {
		for (const [index, debPath] of packagePaths.entries()) {
			const dest = join(tmp, PACKAGES[index].kind);
			mkdirSync(dest, { recursive: true });
			console.log(`[android-bundle] extracting ${PACKAGES[index].name}`);
			await extractDeb(debPath, dest);
			const usr = join(dest, "data/data/com.termux/files/usr");
			const aosp = join(usr, "opt/aosp");
			if (existsSync(aosp)) {
				mkdirSync(join(prefixDir, "opt"), { recursive: true });
				await cp(aosp, join(prefixDir, "opt/aosp"), { recursive: true, force: true, dereference: false });
			}
			const lib = join(usr, "lib");
			if (existsSync(lib)) {
				mkdirSync(join(prefixDir, "lib"), { recursive: true });
				await cp(lib, join(prefixDir, "lib"), { recursive: true, force: true, dereference: false });
			}
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}

	const manifest = {
		kind: "android-aarch64-userspace",
		createdAt: new Date().toISOString(),
		prefix: "experiments/android-arm64/.cache/prefix",
		guestLayout: {
			prefix: "/data/data/com.termux/files/usr",
			system: "/system",
			interpreter: "/system/bin/linker64",
		},
		artifacts: [BOOTSTRAP, ...PACKAGES].map(({ name, url, bytes, sha256 }) => ({ name, url, bytes, sha256 })),
		files: {
			bash: "bin/bash",
			toybox: "opt/aosp/bin/toybox",
			linker64: "opt/aosp/bin/linker64",
			libc: "opt/aosp/lib64/libc.so",
		},
	};
	writeFileSync(manifestPath, JSON.stringify(manifest, null, "\t") + "\n");
	console.log(`[android-bundle] prepared ${prefixDir}`);
	console.log(`[android-bundle] manifest ${manifestPath}`);
}

try {
	await prepare();
} catch (error) {
	console.error(`[android-bundle] ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
