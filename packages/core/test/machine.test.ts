import assert from "node:assert/strict";
import test from "node:test";

import { WebMachine } from "../dist/index.js";

test("boots real Linux and executes programs", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128 });
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});

	assert.equal(machine.state, "running");
	assert.equal(machine.capabilities.guestArch, "aarch64");
	assert.ok(machine.memoryMiB >= 128);

	const uname = await machine.exec("uname", ["-a"]);
	assert.equal(uname.exitCode, 0);
	assert.match(uname.stdout, /Linux .* aarch64 Linux/);

	const arithmetic = await machine.exec("sh", ["-c", "echo WM-$((21*2))"]);
	assert.equal(arithmetic.exitCode, 0);
	assert.match(arithmetic.stdout, /WM-42/);

	const id = await machine.exec("id", ["-u"]);
	assert.equal(id.stdout.trim(), "0");

	assert.match(machine.consoleText(), /unkernel base shell/);
});

test("shares an interactive console and keeps history", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128 });
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});

	const seen: string[] = [];
	const unsubscribe = machine.onOutput((text) => seen.push(text));
	machine.write("echo CONSOLE-$((6*7))\n");

	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline && !machine.consoleText().includes("CONSOLE-42")) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	unsubscribe();

	assert.match(machine.consoleText(), /CONSOLE-42/);
	assert.ok(seen.length > 0);
});

test("rejects invalid memory sizes", async () => {
	await assert.rejects(() => WebMachine.boot({ memoryMiB: 8 }), /memoryMiB/);
});

test("reports the backend contract", () => {
	assert.deepEqual(WebMachine.prototype.constructor, WebMachine);
	assert.equal(WebMachine.crossOriginIsolated(), false);
});
