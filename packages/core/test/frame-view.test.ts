import assert from "node:assert/strict";
import test from "node:test";

import { WebMachine } from "../dist/index.js";

async function waitFor<T>(probe: () => T | null | undefined, timeoutMs = 15_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("timed out waiting for a framebuffer view");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

test("frameView is null without a display", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: false });
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});
	assert.equal(machine.frameView(), null);
});

test("frameView lends the guest framebuffer without a copy", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: { width: 64, height: 64 } });
	t.after(async () => {
		await machine.stop().catch(() => undefined);
	});

	assert.equal(machine.frameView(), null, "nothing draws before /dev/fb0 opens");

	// Hold fb0 open and write one known pixel: XRGB8888 little endian B,G,R,X.
	const process = await machine.spawn(
		"sh",
		["-c", "exec 3>/dev/fb0; printf '\\001\\002\\003\\004' >&3; sleep 20"],
		{ pty: false },
	);
	t.after(() => process.kill());

	const view = await waitFor(() => {
		const candidate = machine.frameView();
		return candidate && candidate.data[0] === 1 && candidate.data[2] === 3 ? candidate : null;
	});
	assert.equal(view.width, 64);
	assert.equal(view.height, 64);
	assert.equal(view.stride, 64 * 4);
	assert.equal(view.format, "xrgb8888");
	assert.equal(view.data.byteLength, view.stride * view.height);
	assert.ok(view.modeSeq > 0);

	// The view aliases the kernel's wasm memory: no per-frame copy.
	const kernel = (machine.kernel as unknown as { kernel: { memory: WebAssembly.Memory } }).kernel;
	assert.equal(view.data.buffer, kernel.memory.buffer);
	assert.ok(view.data.byteOffset > 0, "the framebuffer lives inside wasm linear memory");

	// Bytes B,G,R,X must match the SDK's RGBA reference of the same pixels.
	const frame = machine.frame();
	assert.ok(frame);
	assert.equal(frame.width, view.width);
	assert.equal(frame.height, view.height);
	assert.deepEqual([...view.data.subarray(0, 4)], [1, 2, 3, 4]);
	assert.deepEqual([...frame.data.subarray(0, 4)], [3, 2, 1, 255], "XRGB8888 -> RGBA, alpha 255");
	assert.deepEqual([...view.data.subarray(4, 8)], [0, 0, 0, 0], "the rest of the framebuffer is untouched");
	assert.deepEqual([...frame.data.subarray(4, 8)], [0, 0, 0, 255], "the X byte is not alpha");

	// A pixel change must not change modeSeq; only attach/detach/mode changes do.
	const seq = view.modeSeq;
	const again = machine.frameView();
	assert.equal(again?.modeSeq, seq);

	process.kill();
	await waitFor(() => (machine.frameView() === null ? true : null), 5_000);
});
