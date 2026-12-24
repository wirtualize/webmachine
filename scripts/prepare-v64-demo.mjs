#!/usr/bin/env node
// Stage the pinned v64 browser build, BIOS and verified Alpine ISO inside the
// web app's public directory.
//
//   pnpm setup:v64-demo
//
// The source is experiments/v64/.cache/ (gitignored) and the destination is
// apps/web/public/v64/ (also gitignored). Nothing here is committed: the ISO
// is a copyrighted OS image and the v64 build is a generated binary.
//
// The script fails loudly when `pnpm setup:v64` has not produced the cache.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadPatchSet, patchRecords, samePatches } from "./v64-patches.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CACHE = path.join(ROOT, "experiments/v64/.cache");
const ARTIFACTS = path.join(CACHE, "artifacts.json");
const V64_DIR = path.join(CACHE, "v64");
const IMAGE_DIR = path.join(CACHE, "images");
const PUBLIC = path.join(ROOT, "apps/web/public/v64");
const MANIFEST = path.join(PUBLIC, "manifest.json");
const force = process.argv.includes("--force");

function log(message) {
	console.log("[v64-demo] " + message);
}

function fail(message) {
	console.error("[v64-demo] " + message);
	process.exit(1);
}

function sha256File(file) {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		fs.createReadStream(file)
			.on("error", reject)
			.on("data", (chunk) => hash.update(chunk))
			.on("end", () => resolve(hash.digest("hex")));
	});
}

function requireFile(file, label) {
	if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
		fail(`missing ${label}: ${path.relative(ROOT, file)}\n` +
			"Run `pnpm setup:v64` first (it clones and builds the pinned v64 tree and downloads the verified Alpine ISO), " +
			"then rerun `pnpm setup:v64-demo`.");
	}
}

/** The cache must still hold what `setup:v64` recorded, whatever is staged. */
async function verifySource(source, expectedSize, expectedSha256, label) {
	if (fs.statSync(source).size !== expectedSize || (await sha256File(source)) !== expectedSha256) {
		fail(`${label}: ${path.relative(ROOT, source)} is not the file recorded in artifacts.json ` +
			"(rebuilt or edited since).\nRerun `pnpm setup:v64`, then `pnpm setup:v64-demo`.");
	}
}

async function isStaged(source, target, expectedSize, expectedSha256, link) {
	if (!fs.existsSync(target)) return false;
	const stat = fs.statSync(target);
	if (!stat.isFile() || stat.size !== expectedSize) return false;
	const sourceStat = fs.statSync(source);
	// a build output left hardlinked by an older run is replaced by a copy
	if (!link && sourceStat.ino === stat.ino && sourceStat.dev === stat.dev) return false;
	return (await sha256File(target)) === expectedSha256;
}

/**
 * `link` hardlinks instead of copying: only for the ISOs, which are large and
 * never rewritten in place. A build in the cache may overwrite its outputs, so
 * a hardlink would change the staged file under its recorded digest.
 */
async function stage(source, target, expectedSize, expectedSha256, label, { link = false } = {}) {
	if (!force && (await isStaged(source, target, expectedSize, expectedSha256, link))) {
		log(`${label}: already staged`);
		return;
	}
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.rmSync(target, { force: true });
	if (link) {
		try {
			// A hard link keeps the 66 MiB ISO out of a second copy and still
			// behaves like a normal file to Vite's static server and build copier.
			fs.linkSync(source, target);
		} catch (error) {
			if (error.code !== "EXDEV" && error.code !== "EPERM" && error.code !== "EMLINK") throw error;
			fs.copyFileSync(source, target);
		}
	} else {
		fs.copyFileSync(source, target);
	}
	const digest = await sha256File(target);
	if (digest !== expectedSha256) {
		fail(`${label}: staged SHA-256 ${digest} != expected ${expectedSha256}`);
	}
	log(`${label}: staged ${expectedSize} bytes, sha256 ${digest.slice(0, 16)}…`);
}

async function main() {
	if (!fs.existsSync(ARTIFACTS)) {
		fail(`missing ${path.relative(ROOT, ARTIFACTS)}\n` +
			"Run `pnpm setup:v64` first (it clones/builds the pinned v64 tree and downloads the verified Alpine ISO), " +
			"then rerun `pnpm setup:v64-demo`.");
	}

	let artifacts;
	try {
		artifacts = JSON.parse(fs.readFileSync(ARTIFACTS, "utf8"));
	} catch (error) {
		fail(`cannot parse ${path.relative(ROOT, ARTIFACTS)}: ${error.message}`);
	}

	const iso = artifacts.iso;
	if (!iso?.name || !Number.isSafeInteger(iso.size) || typeof iso.sha256 !== "string") {
		fail("artifacts.json does not contain a valid iso {name,size,sha256}");
	}
	const v64 = artifacts.v64;
	if (!v64?.commit) fail("artifacts.json does not contain the pinned v64 commit");
	const patches = patchRecords(loadPatchSet({ diagnostics: v64.diagnostics === true }));
	if (!samePatches(v64.patches, patches)) {
		fail("the v64 build was not made from the current patches/v64 series.\n" +
			"Rerun `pnpm setup:v64`, then `pnpm setup:v64-demo`.");
	}

	const files = [];
	const add = (sourceRelative, targetRelative, record, label) => {
		if (!record || !Number.isSafeInteger(record.size) || typeof record.sha256 !== "string") {
			fail(`artifacts.json has no size/sha256 for ${sourceRelative}\n` +
				"The cache predates this artifact. Rerun `pnpm setup:v64` to verify the pinned files, then rerun `pnpm setup:v64-demo`.");
		}
		files.push({ source: path.join(V64_DIR, sourceRelative), target: path.join(PUBLIC, targetRelative), record, label });
	};
	add("build/libv86.js", "build/libv86.js", artifacts.artifacts?.["build/libv86.js"], "libv86.js");
	add("build/v86.wasm", "build/v86.wasm", artifacts.artifacts?.["build/v86.wasm"], "v86.wasm");
	add("build/v86-bochs-vga.js", "build/v86-bochs-vga.js", artifacts.artifacts?.["build/v86-bochs-vga.js"], "v86-bochs-vga.js");
	add("build/v86-e1000.js", "build/v86-e1000.js", artifacts.artifacts?.["build/v86-e1000.js"], "v86-e1000.js");
	add("build/v86-tpm.js", "build/v86-tpm.js", artifacts.artifacts?.["build/v86-tpm.js"], "v86-tpm.js");
	add("build/libtpms.wasm", "build/libtpms.wasm", artifacts.artifacts?.["build/libtpms.wasm"], "libtpms.wasm");
	add("bios/seabios.bin", "bios/seabios.bin", artifacts.bios?.["bios/seabios.bin"], "seabios.bin");
	add("bios/vgabios.bin", "bios/vgabios.bin", artifacts.bios?.["bios/vgabios.bin"], "vgabios.bin");
	// OVMF for `?uefi=1` and Secure Boot (`?secureboot=1`). The size/SHA-256
	// in artifacts.json come from the pinned v64 commit and are checked again
	// by stage().
	add("bios/ovmf-code.fd", "bios/ovmf-code.fd", artifacts.bios?.["bios/ovmf-code.fd"], "ovmf-code.fd");
	add("bios/ovmf-vars.fd", "bios/ovmf-vars.fd", artifacts.bios?.["bios/ovmf-vars.fd"], "ovmf-vars.fd");
	add("bios/ovmf-secure-code.fd", "bios/ovmf-secure-code.fd", artifacts.bios?.["bios/ovmf-secure-code.fd"], "ovmf-secure-code.fd");
	add("bios/ovmf-vars-ms.fd", "bios/ovmf-vars-ms.fd", artifacts.bios?.["bios/ovmf-vars-ms.fd"], "ovmf-vars-ms.fd");

	for (const file of files) requireFile(file.source, file.label);
	const isoSource = path.join(IMAGE_DIR, iso.name);
	requireFile(isoSource, iso.name);

	const tpmIso = artifacts.tpm_iso;
	const tpmIsoSource = tpmIso ? path.join(IMAGE_DIR, tpmIso.name) : null;
	if (tpmIso) requireFile(tpmIsoSource, tpmIso.name);

	// all of the cache first: a stale one must not leave a half-restaged app
	for (const file of files) await verifySource(file.source, file.record.size, file.record.sha256, file.label);
	await verifySource(isoSource, iso.size, iso.sha256, "alpine.iso");
	if (tpmIso) await verifySource(tpmIsoSource, tpmIso.size, tpmIso.sha256, "alpine-standard.iso");

	fs.mkdirSync(PUBLIC, { recursive: true });

	for (const file of files) {
		await stage(file.source, file.target, file.record.size, file.record.sha256, file.label);
	}
	await stage(isoSource, path.join(PUBLIC, "alpine.iso"), iso.size, iso.sha256, "alpine.iso", { link: true });
	if (tpmIso) {
		await stage(tpmIsoSource, path.join(PUBLIC, "alpine-standard.iso"), tpmIso.size, tpmIso.sha256, "alpine-standard.iso", { link: true });
	}

	const manifest = {
		schema: 1,
		generatedAt: new Date().toISOString(),
		source: "experiments/v64/.cache",
		v64: {
			commit: v64.commit,
			repo: v64.repo ?? null,
			license: v64.license ?? null,
			patches,
			...(v64.diagnostics === true ? { diagnostics: true } : {}),
		},
		iso: {
			name: iso.name,
			url: "/v64/alpine.iso",
			size: iso.size,
			sha256: iso.sha256,
			sourceUrl: iso.url ?? null,
		},
		...(tpmIso ? {
			tpmIso: {
				name: tpmIso.name,
				url: "/v64/alpine-standard.iso",
				size: tpmIso.size,
				sha256: tpmIso.sha256,
				sourceUrl: tpmIso.url ?? null,
			},
		} : {}),
		files: Object.fromEntries([
			...files.map((file) => [path.relative(PUBLIC, file.target), { size: file.record.size, sha256: file.record.sha256 }]),
			["alpine.iso", { size: iso.size, sha256: iso.sha256 }],
			...(tpmIso ? [["alpine-standard.iso", { size: tpmIso.size, sha256: tpmIso.sha256 }]] : []),
		]),
	};
	fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
	log(`wrote ${path.relative(ROOT, MANIFEST)}`);
	log(`ready: http://localhost:5173/v64.html (${(iso.size / 1024 / 1024).toFixed(1)} MiB ISO, Range-served by Vite)`);
}

await main();
