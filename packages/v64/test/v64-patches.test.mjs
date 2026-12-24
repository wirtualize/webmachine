// How the patch series reaches the pinned checkout (scripts/v64-patches.mjs),
// on a throwaway git repository; and, when the real checkout is cached, that
// the committed series applies to the pin.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { expectedTree, loadPatchSet, syncCheckout } from "../../../scripts/v64-patches.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const V64_DIR = path.join(ROOT, "experiments/v64/.cache/v64");

function git(cwd, ...args) {
	const result = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@invalid", ...args], {
		encoding: "utf8",
	});
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout;
}

const replace = (file, from, to) =>
	`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

/** A two-file repository, a two-file fix and an opt-in diagnostics patch. */
function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "wm-patch-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const checkout = path.join(root, "checkout");
	const dir = path.join(root, "patches");
	const backups = path.join(root, "discarded");
	fs.mkdirSync(checkout);
	fs.mkdirSync(path.join(dir, "diagnostics"), { recursive: true });
	git(checkout, "init", "-q");
	const write = (name, text) => fs.writeFileSync(path.join(checkout, name), text);
	const read = (name) => fs.readFileSync(path.join(checkout, name), "utf8");
	write("a.js", "a\n");
	write("b.js", "b\n");
	write("c.js", "c\n");
	write(".gitignore", "build/\n");
	git(checkout, "add", "-A");
	git(checkout, "commit", "-q", "-m", "pin");
	const commit = git(checkout, "rev-parse", "HEAD").trim();
	fs.writeFileSync(path.join(dir, "0001-fix.patch"), "why\n---\n" + replace("a.js", "a", "A") + replace("b.js", "b", "B"));
	fs.writeFileSync(path.join(dir, "diagnostics/0001-trace.patch"), replace("c.js", "c", "C"));
	const sync = (options = {}, known_tree) =>
		syncCheckout({ checkout, commit, patches: loadPatchSet({ dir, ...options }), known_tree, backup_dir: backups });
	const discarded = () => (fs.existsSync(backups) ? fs.readdirSync(backups) : []);
	return { checkout, commit, dir, backups, write, read, sync, discarded };
}

test("applies to a clean pin, then leaves it alone", (t) => {
	const f = fixture(t);
	fs.mkdirSync(path.join(f.checkout, "build"));
	f.write("build/out", "kept\n");
	const first = f.sync();
	assert.equal(first.changed, true);
	assert.deepEqual([f.read("a.js"), f.read("b.js"), f.read("c.js")], ["A\n", "B\n", "c\n"]);
	const second = f.sync({}, first.tree);
	assert.deepEqual(second, { tree: first.tree, changed: false });
	assert.equal(f.read("build/out"), "kept\n", "ignored build outputs are not part of the tree");
	assert.deepEqual(f.discarded(), []);
});

for (const [name, damage] of [
	["a half-patched checkout", (f) => f.write("b.js", "b\n")],
	["a hand edit on top of the patches", (f) => f.write("c.js", "hand edit\n")],
	["an untracked source file", (f) => f.write("stray.js", "x\n")],
]) {
	test(`detects ${name}, saves it and restores the series`, (t) => {
		const f = fixture(t);
		const first = f.sync();
		damage(f);
		const second = f.sync({}, first.tree);
		assert.deepEqual(second, { tree: first.tree, changed: true });
		assert.deepEqual([f.read("a.js"), f.read("b.js"), f.read("c.js")], ["A\n", "B\n", "c\n"]);
		assert.equal(fs.existsSync(path.join(f.checkout, "stray.js")), false);
		assert.equal(f.discarded().length, 1);
		assert.match(fs.readFileSync(path.join(f.backups, f.discarded()[0]), "utf8"), /^diff --git /);
	});
}

test("diagnostics are opt-in and are removed again", (t) => {
	const f = fixture(t);
	const plain = f.sync();
	const traced = f.sync({ diagnostics: true }, plain.tree);
	assert.equal(traced.changed, true);
	assert.equal(f.read("c.js"), "C\n");
	const back = f.sync({}, traced.tree);
	assert.deepEqual(back, { tree: plain.tree, changed: true });
	assert.equal(f.read("c.js"), "c\n");
	assert.deepEqual(f.discarded(), [], "its own earlier output is not worth saving");
});

test("an edited patch replaces the previous one", (t) => {
	const f = fixture(t);
	const first = f.sync();
	fs.writeFileSync(path.join(f.dir, "0001-fix.patch"), replace("a.js", "a", "A2"));
	const second = f.sync({}, first.tree);
	assert.notEqual(second.tree, first.tree);
	assert.deepEqual([f.read("a.js"), f.read("b.js")], ["A2\n", "b\n"]);
});

test("a patch that does not apply fails loudly and touches nothing", (t) => {
	const f = fixture(t);
	fs.writeFileSync(path.join(f.dir, "0002-broken.patch"), replace("a.js", "nothing like this", "x"));
	f.write("a.js", "local\n");
	assert.throws(() => f.sync(), /0002-broken\.patch does not apply/);
	assert.equal(f.read("a.js"), "local\n");
});

test("the default series is the HPET fix without diagnostics", () => {
	assert.deepEqual(loadPatchSet().map((patch) => patch.name), ["0001-hpet-non-legacy.patch"]);
	assert.deepEqual(loadPatchSet({ diagnostics: true }).map((patch) => patch.name), [
		"0001-hpet-non-legacy.patch",
		"diagnostics/0001-wm-watch.patch",
	]);
});

const skip = fs.existsSync(path.join(V64_DIR, ".git")) ? false : "no v64 checkout; run `pnpm setup:v64`";

test("both committed series apply to the pinned commit", { skip }, () => {
	const pin = fs.readFileSync(path.join(ROOT, "scripts/fetch-v64.mjs"), "utf8").match(/V64_COMMIT = "([0-9a-f]{40})"/)[1];
	assert.notEqual(expectedTree(V64_DIR, pin, loadPatchSet()), expectedTree(V64_DIR, pin, loadPatchSet({ diagnostics: true })));
});
