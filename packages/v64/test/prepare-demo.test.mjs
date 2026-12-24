// scripts/prepare-v64-demo.mjs never stages something other than what
// `setup:v64` recorded. Runs a copy of the script over a small fake cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadPatchSet, patchRecords } from "../../../scripts/v64-patches.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BUILD = ["libv86.js", "v86.wasm", "v86-bochs-vga.js", "v86-e1000.js", "v86-tpm.js", "libtpms.wasm"]
	.map((name) => `build/${name}`);
const BIOS = ["seabios.bin", "vgabios.bin", "ovmf-code.fd", "ovmf-vars.fd", "ovmf-secure-code.fd", "ovmf-vars-ms.fd"]
	.map((name) => `bios/${name}`);

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-demo-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	for (const name of ["scripts/prepare-v64-demo.mjs", "scripts/v64-patches.mjs", "patches/v64"]) {
		fs.cpSync(path.join(ROOT, name), path.join(root, name), { recursive: true });
	}
	const cache = path.join(root, "experiments/v64/.cache");
	const staged = path.join(root, "apps/web/public/v64");
	const put = (file, text) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return { size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
	};
	const artifacts = {
		v64: { commit: "0".repeat(40), patches: patchRecords(loadPatchSet()) },
		iso: { name: "a.iso", ...put(path.join(cache, "images/a.iso"), "iso bytes") },
		artifacts: Object.fromEntries(BUILD.map((name) => [name, put(path.join(cache, "v64", name), `built ${name}`)])),
		bios: Object.fromEntries(BIOS.map((name) => [name, put(path.join(cache, "v64", name), `bios ${name}`)])),
	};
	const record = (value = artifacts) => fs.writeFileSync(path.join(cache, "artifacts.json"), JSON.stringify(value));
	record();
	const run = () => spawnSync(process.execPath, [path.join(root, "scripts/prepare-v64-demo.mjs")], { encoding: "utf8" });
	const read = (file) => fs.readFileSync(file, "utf8");
	return { cache, staged, artifacts, record, run, read };
}

test("stages copies of the recorded build and names the patches in the manifest", (t) => {
	const f = fixture(t);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	const manifest = JSON.parse(f.read(path.join(f.staged, "manifest.json")));
	assert.deepEqual(manifest.v64.patches, patchRecords(loadPatchSet()));
	assert.equal(manifest.files["build/v86.wasm"].sha256, f.artifacts.artifacts["build/v86.wasm"].sha256);
	// a later build writing into the cache must not reach the staged file
	fs.writeFileSync(path.join(f.cache, "v64/build/v86.wasm"), "other build/v86.wasm");
	assert.equal(f.read(path.join(f.staged, "build/v86.wasm")), "built build/v86.wasm");
});

test("replaces a staged file that does not match, including an old hardlink", (t) => {
	const f = fixture(t);
	assert.equal(f.run().status, 0);
	const wasm = path.join(f.staged, "build/v86.wasm");
	const bundle = path.join(f.staged, "build/libv86.js");
	fs.writeFileSync(wasm, "BUILT build/v86.wasm");
	fs.rmSync(bundle);
	fs.linkSync(path.join(f.cache, "v64/build/libv86.js"), bundle);
	const result = f.run();
	assert.equal(result.status, 0, result.stderr);
	assert.equal(f.read(wasm), "built build/v86.wasm");
	assert.notEqual(fs.statSync(bundle).ino, fs.statSync(path.join(f.cache, "v64/build/libv86.js")).ino);
});

test("refuses a cache rebuilt since artifacts.json, and leaves the staged app alone", (t) => {
	const f = fixture(t);
	assert.equal(f.run().status, 0);
	const manifest = f.read(path.join(f.staged, "manifest.json"));
	// same size, same inode: what a hand-run `make` does
	fs.writeFileSync(path.join(f.cache, "v64/build/v86.wasm"), "BUILT build/v86.wasm");
	const result = f.run();
	assert.equal(result.status, 1);
	assert.match(result.stderr, /v86\.wasm.*not the file recorded[\s\S]*pnpm setup:v64/);
	assert.equal(f.read(path.join(f.staged, "build/v86.wasm")), "built build/v86.wasm");
	assert.equal(f.read(path.join(f.staged, "manifest.json")), manifest);
});

test("refuses a build from another patch series, or with no record", (t) => {
	const f = fixture(t);
	f.record({ ...f.artifacts, v64: { commit: f.artifacts.v64.commit } });
	assert.match(f.run().stderr, /not made from the current patches/);
	fs.rmSync(path.join(f.cache, "artifacts.json"));
	const result = f.run();
	assert.equal(result.status, 1);
	assert.match(result.stderr, /missing experiments\/v64\/\.cache\/artifacts\.json/);
	assert.equal(fs.existsSync(f.staged), false);
});
