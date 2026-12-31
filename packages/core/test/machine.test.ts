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
	assert.deepEqual(machine.capabilities.graphics, ["framebuffer"]);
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

test("accepts the guest GL opt-in and reports it cannot provide one in Node", async (t) => {
	// Node has no WebGL2, so Unkernel logs and ignores `gl`. The option is
	// still part of the spec, and the SDK must not claim a renderer it lacks.
	const machine = await WebMachine.boot({ memoryMiB: 128, gl: true, display: false });
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});

	assert.equal(machine.spec.gl, true);
	assert.equal(machine.gl, undefined);
	assert.deepEqual(machine.capabilities.graphics, ["framebuffer"]);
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

test("snapshots and restores a machine", async (t) => {
	const original = await WebMachine.boot({ memoryMiB: 128, display: false });
	t.after(async () => {
		await original.stop().catch(() => undefined);
	});
	await original.exec("sh", ["-c", "echo snapshot-marker > /tmp/wm-snapshot"]);
	const snapshot = await original.snapshotBytes({ stop: true });
	await original.exited;
	assert.equal(original.state, "stopped");
	assert.ok(snapshot.byteLength > 0);
	assert.ok(snapshot.byteLength < 128 * 1024 * 1024, "encoded snapshot should omit zero pages");

	const restored = await WebMachine.restoreBytes(snapshot, { display: false });
	t.after(async () => {
		await restored.stop().catch(() => undefined);
	});
	assert.equal(restored.state, "running");
	const result = await restored.exec("cat", ["/tmp/wm-snapshot"]);
	assert.equal(result.stdout.trim(), "snapshot-marker");
});

test("rejects invalid memory sizes", async () => {
	await assert.rejects(() => WebMachine.boot({ memoryMiB: 8 }), /memoryMiB/);
});

test("accepts a worker persistent-disk restore spec", async () => {
	// Worker mode builds the disk inside the worker from the spec; Unkernel
	// opens the same IndexedDB store and checks the snapshot's disk state.
	// It must not be refused before the snapshot is read (a real disk snapshot
	// is a browser test). The invalid manifest fails on its own merits.
	await assert.rejects(
		() => WebMachine.restoreFromChunks({}, () => undefined, { worker: true, persistence: true }),
		(error: Error) => !/worker mode is not supported/.test(error.message),
	);
});

test("refuses an already-open dataDisk in worker mode", async () => {
	// A CowDisk object cannot cross to the worker; reopening the store by
	// persistence: true is the supported path. Refuse on boot too, even when
	// persistence was left false, instead of silently dropping the disk.
	await assert.rejects(
		() => WebMachine.restore({} as never, { worker: true, dataDisk: {} as never }),
		/already-open dataDisk/,
	);
	await assert.rejects(
		() => WebMachine.boot({ worker: true, dataDisk: {} as never }),
		/already-open dataDisk/,
	);
});

test("reports the backend contract", () => {
	assert.deepEqual(WebMachine.prototype.constructor, WebMachine);
	assert.equal(WebMachine.crossOriginIsolated(), false);
});
