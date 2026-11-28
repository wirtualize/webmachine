import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const cli = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist/cli.js");

test("wm info reports the backend and support", async () => {
	const { stdout } = await run(process.execPath, [cli, "info"], { timeout: 60_000 });
	const info = JSON.parse(stdout);
	assert.equal(info.name, "Wirtualize WebMachine");
	assert.equal(info.backend, "unkernel");
	assert.equal(info.backends[0].id, "unkernel");
	assert.equal(info.backends[1].id, "v64");
	assert.equal(info.backends[1].guestArch, "x86_64");
	assert.equal(info.support.ok, true);
});

test("wm doctor reports runtime and optional assets", async () => {
	const { stdout } = await run(process.execPath, [cli, "doctor", "--json"], { timeout: 60_000 });
	const report = JSON.parse(stdout);
	assert.equal(report.ok, true);
	assert.ok(Array.isArray(report.checks));
	assert.equal(report.checks.find((check: { name: string }) => check.name === "wasm-support").ok, true);
	assert.ok(report.checks.some((check: { name: string }) => check.name === "alpine-image"));
});

test("wm boot runs a guest command", async () => {
	const { stdout } = await run(process.execPath, [cli, "boot", "--quiet", "--", "uname", "-a"], { timeout: 120_000 });
	assert.match(stdout, /aarch64 Linux/);
});

test("wm boot propagates the guest exit code", async () => {
	await assert.rejects(
		() => run(process.execPath, [cli, "boot", "--quiet", "--", "sh", "-c", "exit 7"], { timeout: 120_000 }),
		(error: { code?: number }) => error.code === 7,
	);
});
