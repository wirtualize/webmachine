#!/usr/bin/env node
// Builds v86.wasm from the pinned source plus patches, in a scratch copy: the
// checkout stays as it is.
//   node tests/x86-diff/build-variant.mjs NAME PATCH...
// prints the path of the build, for run.mjs --wasm.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BUILD_DIR, V64_COMMIT, V64_DIR } from "./lib/layout.mjs";

export function build_variant(name, patches) {
	const directory = path.join(BUILD_DIR, "variants", name);
	const run = (command, args) => {
		const result = spawnSync(command, args, { encoding: "utf8", cwd: directory });
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(`${name}: ${command} ${args.slice(0, 4).join(" ")} failed\n${(result.stdout + result.stderr).slice(-4000)}`);
	};
	fs.mkdirSync(directory, { recursive: true });
	// the tracked files at the pin, whatever the checkout has changed
	for (const p of ["src", "gen", "tests"]) fs.rmSync(path.join(directory, p), { recursive: true, force: true });
	const archive = path.join(directory, "source.tar");
	run("git", ["-C", V64_DIR, "archive", "-o", archive, V64_COMMIT, "src/rust", "gen", "tools/rust-lld-wrapper", "Cargo.toml"]);
	run("tar", ["-xf", archive]);
	fs.rmSync(archive);
	// generated and C inputs of the build, and the (untracked) lock file; no patch here changes them
	fs.copyFileSync(path.join(V64_DIR, "Cargo.lock"), path.join(directory, "Cargo.lock"));
	fs.cpSync(path.join(V64_DIR, "src/rust/gen"), path.join(directory, "src/rust/gen"), { recursive: true });
	fs.mkdirSync(path.join(directory, "build"), { recursive: true });
	for (const object of ["softfloat.o", "zstddeclib.o"]) fs.copyFileSync(path.join(V64_DIR, "build", object), path.join(directory, "build", object));
	for (const patch of patches) run("patch", ["-p1", "--batch", "-i", path.resolve(patch)]);
	run("cargo", ["rustc", "--release", "--target", "wasm32-unknown-unknown", "--target-dir", "build", "--", "-C", "linker=tools/rust-lld-wrapper",
		"-C", "link-args=--import-table --global-base=4096 ", "-C", "link-args=build/softfloat.o", "-C", "link-args=build/zstddeclib.o",
		"-C", "target-feature=+bulk-memory", "-C", "target-feature=+multivalue", "-C", "target-feature=+simd128"]);
	return path.join(directory, "build/wasm32-unknown-unknown/release/v86.wasm");
}

if (import.meta.main) {
	const [name, ...patches] = process.argv.slice(2);
	if (!name) { console.error("usage: build-variant.mjs NAME PATCH..."); process.exit(2); }
	console.log(build_variant(name, patches));
}
