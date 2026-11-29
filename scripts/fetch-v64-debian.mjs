#!/usr/bin/env node
// Fetch and verify the Debian 13 (trixie) x86_64 netinst ISO used by the v64
// Debian installer-screen proof.
//
//   pnpm setup:v64-debian
//   pnpm setup:v64-debian -- --force     re-download even when cached
//
// The image lands in experiments/v64/.cache/debian/ (gitignored). Nothing is
// committed: the ISO is a 700 MB Debian release image and its licences apply.
// The published digest is pinned in this file, so a mirror substitution or a
// partial download is refused instead of booted.
//
// Source of the pin (checked 2026-11-29):
//   https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/SHA256SUMS
//   https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.8.0-amd64-netinst.iso
// Debian 13.8.0 is the current trixie point release on that mirror date
// (Last-Modified 2026-11-21). `current` moves when the next point release is
// published; rerun against the new SHA256SUMS and update this pin deliberately.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CACHE = path.join(ROOT, "experiments/v64/.cache");
const DEBIAN_DIR = path.join(CACHE, "debian");
const METADATA = path.join(DEBIAN_DIR, "debian.json");

export const DEBIAN = {
    release: "13.8.0",
    codename: "trixie",
    name: "debian-13.8.0-amd64-netinst.iso",
    url: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.8.0-amd64-netinst.iso",
    sums_url: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/SHA256SUMS",
    // Published SHA-256 of debian-13.8.0-amd64-netinst.iso in the mirror's
    // SHA256SUMS (see the header above).
    sha256: "3770c7a54890f7574a68a8b402e553806a81d6bccfb379554caad3a9a857931e",
};

// Refuse to start a download that would leave the host under this much free
// space. The shared development host also runs other guests and builds.
const MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024;

const force = process.argv.includes("--force");

function log(message) {
	console.log("[v64-debian] " + message);
}

function fail(message) {
	console.error("[v64-debian] " + message);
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

function freeBytes() {
	try {
		const stats = fs.statfsSync(ROOT);
		return Number(stats.bavail) * Number(stats.bsize);
	} catch {
		return null;
	}
}

async function download(destination) {
	const temporary = destination + ".part";
	fs.rmSync(temporary, { force: true });
	const response = await fetch(DEBIAN.url, { redirect: "follow" });
	if (!response.ok || !response.body) {
		throw new Error(`GET ${DEBIAN.url} -> HTTP ${response.status} ${response.statusText}`);
	}
	const declared = Number(response.headers.get("content-length"));
	log(`downloading ${DEBIAN.name}${declared ? ` (${(declared / 1e6).toFixed(1)} MB)` : ""}`);

	const hash = createHash("sha256");
	let bytes = 0;
	const out = fs.createWriteStream(temporary);
	const finished = new Promise((resolve, reject) => {
		out.on("error", reject);
		out.on("finish", resolve);
	});
	try {
		for await (const chunk of response.body) {
			hash.update(chunk);
			bytes += chunk.length;
			if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
			if (bytes % (64 * 1024 * 1024) < chunk.length) {
				log(`${(bytes / 1e6).toFixed(0)} MB received`);
			}
		}
		out.end();
		await finished;
	} catch (error) {
		out.destroy();
		fs.rmSync(temporary, { force: true });
		throw error;
	}

	const digest = hash.digest("hex");
	if (digest !== DEBIAN.sha256) {
		fs.rmSync(temporary, { force: true });
		throw new Error(
			`SHA-256 mismatch: downloaded ${digest}, the pinned digest is ${DEBIAN.sha256}. ` +
				"The file was deleted; update the pin deliberately after checking " + DEBIAN.sums_url,
		);
	}
	if (declared && bytes !== declared) {
		fs.rmSync(temporary, { force: true });
		throw new Error(`size mismatch: received ${bytes} bytes, the server declared ${declared}`);
	}
	fs.renameSync(temporary, destination);
	log(`verified ${bytes} bytes, sha256 ${digest}`);
	return { bytes, sha256: digest };
}

async function main() {
	fs.mkdirSync(DEBIAN_DIR, { recursive: true });
	const iso = path.join(DEBIAN_DIR, DEBIAN.name);
	const free = freeBytes();
	if (free !== null) log(`free space: ${(free / 1e9).toFixed(2)} GB`);

	let record = null;
	if (!force && fs.existsSync(iso)) {
		const size = fs.statSync(iso).size;
		const digest = await sha256File(iso);
		if (digest === DEBIAN.sha256) {
			record = { bytes: size, sha256: digest };
			log(`cached ${DEBIAN.name}: ${size} bytes, sha256 ${digest}`);
		} else {
			log(`cached ${DEBIAN.name} has sha256 ${digest}, expected ${DEBIAN.sha256}; re-downloading`);
			fs.rmSync(iso, { force: true });
		}
	}

	if (!record) {
		if (free !== null && free < MIN_FREE_BYTES) {
			fail(
				`refusing to download ${DEBIAN.name}: ${(free / 1e9).toFixed(2)} GB free, ` +
					`the safety floor is ${(MIN_FREE_BYTES / 1e9).toFixed(0)} GB. Free space first.`,
			);
		}
		try {
			record = await download(iso);
		} catch (error) {
			fail(error.message);
		}
	}

	const metadata = {
		schema: 1,
		distro: "debian",
		release: DEBIAN.release,
		codename: DEBIAN.codename,
		arch: "x86_64",
		flavour: "netinst",
		name: DEBIAN.name,
		url: DEBIAN.url,
		sums_url: DEBIAN.sums_url,
		size: record.bytes,
		sha256: record.sha256,
		cached: path.relative(ROOT, iso),
		verified_at: new Date().toISOString(),
	};
	fs.writeFileSync(METADATA, JSON.stringify(metadata, null, 2) + "\n");
	log(`wrote ${path.relative(ROOT, METADATA)}`);
	log("next: pnpm test:v64-debian (needs the pinned v64 build from `pnpm setup:v64`)");
}

await main();
