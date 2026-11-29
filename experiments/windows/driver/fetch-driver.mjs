#!/usr/bin/env node
// Fetch the signed Intel PRO/1000 (e1000, 8086:100E) x64 driver package that
// the Windows lab attaches as CD media, verify it, and extract the files that
// pnputil needs. Nothing downloaded here is committed.
//
//   node experiments/windows/driver/fetch-driver.mjs
//
// Source: Microsoft Update Catalog, "Intel - Network - Intel(R) PRO/1000 MT
// Desktop Adapter", update ID 058ba7a4-06f4-472e-ae13-7c680a404649.
//
// This is the newest package Microsoft publishes for DEV_100E. It is Intel's
// 8.3.15.0 WHQL-signed x64 package (2008-09-23) whose INF targets
// NTamd64.6.0/6.0.1; Windows 10 resolves that decoration to its 6.0 install
// section. Whether Windows 10 19044 actually binds it is measured in
// experiments/windows/driver/README.md; the download is pinned by SHA-256 so a
// changed package cannot slip in.
//
// The CAB is extracted with a static 7-Zip. A system 7z/7zz is used when
// present; otherwise the pinned 7z2606-linux-x64 build is downloaded to the
// gitignored cache and its published SHA-256 is checked before use.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const CACHE = path.join(HERE, ".cache");
const EXTRACTED = path.join(CACHE, "e1000-vista-x64");

export const DRIVER = {
	catalogSearch: "https://www.catalog.update.microsoft.com/Search.aspx?q=Intel%20PRO%2F1000%20MT",
	updateId: "058ba7a4-06f4-472e-ae13-7c680a404649",
	title: "Intel - Network - Intel(R) PRO/1000 MT Desktop Adapter",
	version: "8.3.15.0 (2008-09-23, Windows Vista / Server 2008 x64)",
	url:
		"https://catalog.s.download.windowsupdate.com/msdownload/update/driver/drvs/2008/10/" +
		"20215118_8bae4ec2a82eafff6358033d45f92fefb5401849.cab",
	size: 144_410,
	sha256: "8b3756d591b114bc712f89457bf0f09e27804c84eb382706983170473424d0a8",
};

const SEVEN_ZIP = {
	name: "7z2606-linux-x64.tar.xz",
	url: "https://github.com/ip7z/7zip/releases/download/26.06/7z2606-linux-x64.tar.xz",
	sha256: "2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e",
};

const REQUIRED = ["e1g6032e.inf", "e1g6032e.sys", "e1g6032e.cat"];

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function fileSha256(file) {
	return sha256(fs.readFileSync(file));
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed (${result.status})\n${result.stderr || result.stdout || ""}`);
	}
	return result.stdout;
}

async function download(url, destination, expectedSha256, expectedSize, label) {
	if (fs.existsSync(destination)) {
		const digest = fileSha256(destination);
		if (digest === expectedSha256) {
			console.log(`[e1000-driver] ${label}: cached, sha256 ${digest}`);
			return;
		}
		console.log(`[e1000-driver] ${label}: cached file has sha256 ${digest}; re-downloading`);
	}
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	console.log(`[e1000-driver] ${label}: downloading ${url}`);
	const response = await fetch(url, { redirect: "follow" });
	assert.ok(response.ok, `${url}: HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const digest = sha256(bytes);
	assert.equal(digest, expectedSha256, `${label}: SHA-256 mismatch (got ${digest})`);
	if (expectedSize !== undefined) {
		assert.equal(bytes.length, expectedSize, `${label}: size mismatch`);
	}
	const partial = `${destination}.part`;
	fs.writeFileSync(partial, bytes);
	fs.renameSync(partial, destination);
	console.log(`[e1000-driver] ${label}: ${bytes.length} bytes, sha256 ${digest}`);
}

function findTool() {
	for (const name of ["7zz", "7z"]) {
		const probe = spawnSync(name, ["i"], { encoding: "utf8" });
		if (!probe.error && probe.status === 0) return { command: name, version: probe.stdout.split("\n")[1] ?? name };
	}
	return null;
}

async function ensureSevenZip() {
	const found = findTool();
	if (found) return found;
	const toolDir = path.join(CACHE, "tools");
	const archive = path.join(toolDir, SEVEN_ZIP.name);
	await download(SEVEN_ZIP.url, archive, SEVEN_ZIP.sha256, undefined, "7-Zip");
	// Extract with the system tar; the archive is pinned above.
	run("tar", ["xf", archive, "-C", toolDir]);
	const command = path.join(toolDir, "7zz");
	assert.ok(fs.existsSync(command), "7zz was not extracted");
	return { command, version: run(command, ["i"]).split("\n")[1] ?? command };
}

async function main() {
	fs.mkdirSync(CACHE, { recursive: true });
	const cab = path.join(CACHE, "e1000-win-vista-x64.cab");
	await download(DRIVER.url, cab, DRIVER.sha256, DRIVER.size, "Intel PRO/1000 x64 CAB");

	const sevenZip = await ensureSevenZip();
	console.log(`[e1000-driver] extractor: ${sevenZip.command} (${sevenZip.version.trim()})`);
	fs.rmSync(EXTRACTED, { recursive: true, force: true });
	fs.mkdirSync(EXTRACTED, { recursive: true });
	run(sevenZip.command, ["x", "-y", `-o${EXTRACTED}`, cab]);

	const extracted = new Map(
		fs.readdirSync(EXTRACTED).map((name) => [name.toLowerCase(), name]),
	);
	for (const file of REQUIRED) {
		assert.ok(extracted.has(file), `missing ${file} after extraction`);
	}
	const infName = extracted.get("e1g6032e.inf");
	const inf = fs.readFileSync(path.join(EXTRACTED, infName), "utf8");
	assert.ok(/PCI\\VEN_8086&DEV_100E/i.test(inf), "INF does not list PCI\\VEN_8086&DEV_100E");
	assert.ok(/CatalogFile\s*=\s*e1g6032e\.cat/i.test(inf), "INF does not name its catalog");

	const files = [...extracted.values()].sort();
	console.log("[e1000-driver] extracted:");
	for (const file of files) {
		const full = path.join(EXTRACTED, file);
		console.log(`  ${file}  ${fs.statSync(full).size} bytes  sha256 ${fileSha256(full)}`);
	}
	console.log(`[e1000-driver] ready in ${path.relative(REPO_ROOT, EXTRACTED)}`);
	console.log("[e1000-driver] next: build the CD with build-driver-iso.py");
}

await main();
