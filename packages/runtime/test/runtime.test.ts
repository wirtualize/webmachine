import assert from "node:assert/strict";
import test from "node:test";

import { V64Machine, bootMachine, fromV64 } from "../dist/index.js";

test("boots and controls the Unkernel backend through one contract", async (t) => {
	const machine = await bootMachine({
		backend: "unkernel",
		spec: { memoryMiB: 128, display: false },
	});
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});

	assert.equal(machine.backend, "unkernel");
	assert.equal(machine.state, "running");
	assert.equal(machine.capabilities.guestArch, "aarch64");

	const result = await machine.exec("uname", ["-m"]);
	assert.equal(result.exitCode, 0);
	assert.match(result.stdout, /aarch64/);
	assert.equal(result.stderr, "");

	const output: string[] = [];
	const unsubscribe = machine.onOutput((text) => output.push(text));
	machine.write("echo CONTRACT-$((6*7))\n");
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline && !output.join("").includes("CONTRACT-42")) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	unsubscribe();
	assert.match(output.join(""), /CONTRACT-42/);

	await machine.stop();
	assert.equal(machine.state, "stopped");
});

test("adapts a v64 machine without pretending it booted", async () => {
	const raw = new V64Machine({ memoryMiB: 512, cpus: 1 });
	const machine = fromV64(raw);
	assert.equal(machine.backend, "v64");
	assert.equal(machine.state, "created");
	assert.equal(machine.capabilities.guestArch, "x86_64");
	assert.deepEqual(machine.capabilities.display, ["text-vga"]);
	await machine.stop();
	assert.equal(machine.state, "stopped");
});
