import assert from "node:assert/strict";
import test from "node:test";

import { WebMachine } from "../dist/index.js";
import { GpuScanout } from "../dist/scanout.js";

/** Stands in for the WebGL2 context, which Node does not have. */
function fakeContext() {
	let lost = false;
	return {
		isContextLost: () => lost,
		getExtension: () => ({
			loseContext: () => {
				lost = true;
			},
		}),
	};
}

function fakeHandle() {
	const stats = {
		presents: 0, reads: 0, errors: 0, glErrors: 0, lastError: "", contextLost: false, losses: 0, renewals: 0,
	};
	const gpu = {
		scanout: null as null | Record<string, number>,
		stats,
		context: fakeContext(),
		drawFrame: () => true,
		texture: () => ({ gl: gpu.context }),
	};
	const display = { mode: null as null | object, pixels: () => null as null | Uint8Array };
	return { gl: { gpu }, kernel: { display } };
}

const shown = { resource: 2, x: 0, y: 0, width: 640, height: 480, seq: 1 };
const context2d = {} as CanvasRenderingContext2D;

test("a machine without a 3D renderer has no scanout", async (t) => {
	assert.equal(GpuScanout.of(undefined), undefined);
	assert.equal(GpuScanout.of({ gl: {} }), undefined);
	const machine = await WebMachine.boot({ memoryMiB: 128, gl: true, gpu: true });
	t.after(() => machine.stop().catch(() => undefined));
	assert.equal(machine.gpu, undefined, "Node has no WebGL2");
});

test("a scanout is lost only while its dead client still has the display", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const scanout = GpuScanout.of(handle)!;
	assert.equal(scanout.scanout, null);
	assert.equal(scanout.drawFrame(context2d), null);
	assert.equal(scanout.scanoutLost, false);

	handle.kernel.display.mode = {};
	assert.equal(scanout.scanoutLost, false, "the renderer is still loading");
	gpu.scanout = shown;
	assert.deepEqual(scanout.scanout, shown);
	assert.equal(scanout.drawFrame(context2d), true);

	gpu.scanout = null;
	Object.assign(gpu.stats, { losses: 1, contextLost: true });
	assert.equal(scanout.scanoutLost, true);
	// Another program renews the renderer; this one's picture stays gone.
	Object.assign(gpu.stats, { renewals: 1, contextLost: false });
	assert.equal(scanout.scanoutLost, true);

	handle.kernel.display.pixels = () => new Uint8Array(4);
	assert.equal(scanout.scanoutLost, false, "the framebuffer is shown again");
	handle.kernel.display.mode = null;
	assert.equal(scanout.scanoutLost, false);
});

test("release gives back every WebGL2 context that presented", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const scanout = GpuScanout.of(handle)!;
	const first = gpu.context;
	gpu.scanout = shown;
	void scanout.scanout;
	const second = (gpu.context = fakeContext());
	gpu.stats.renewals = 1;
	void scanout.scanout;

	scanout.release();
	assert.equal(first.isContextLost(), true);
	assert.equal(second.isContextLost(), true);
});

test("release also gives back a context the scanout getter never observed", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const scanout = GpuScanout.of(handle)!;
	const context = gpu.context;
	gpu.scanout = shown;
	// The machine stops before the page ever polls `machine.gpu.scanout`.
	scanout.release();
	assert.equal(context.isContextLost(), true);
});

test("release gives back a renewed context the getter did not observe", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const scanout = GpuScanout.of(handle)!;
	const first = gpu.context;
	gpu.scanout = shown;
	void scanout.scanout;
	const second = (gpu.context = fakeContext());
	gpu.stats.renewals = 1;
	// Renewal happened after the last poll; release must still probe the new one.
	scanout.release();
	assert.equal(first.isContextLost(), true);
	assert.equal(second.isContextLost(), true);
});

test("repeated same-size display events are skipped only with the GPU device", () => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const mode = { width: 640, height: 480, stride: 2560, format: 875713112 };
	for (const gpu of [false, true]) {
		const machine = new Ctor({ memoryMiB: 128, gpu });
		const events: unknown[] = [];
		machine.on("display", (next) => events.push(next));
		type KernelOptions = {
			onDisplay(mode: { width: number; height: number; stride: number; format: number } | null): void;
		};
		const options = (
			machine as unknown as {
				buildKernelOptions(disks: unknown[], boot: object): KernelOptions;
			}
		).buildKernelOptions([], {});
		options.onDisplay(mode);
		options.onDisplay({ ...mode });
		assert.equal(events.length, gpu ? 1 : 2, gpu ? "gpu: page flips are skipped" : "no gpu: events unchanged");
	}
});

test("a late boot failure stops the kernel and drops the graphics handle", async (t) => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, display: false });
	let kernel: { exited: Promise<unknown>; stop(): Promise<unknown> } | undefined;
	const unsubscribe = machine.on("state", (state) => {
		if (state !== "running") return;
		kernel = (machine as unknown as { kernel: typeof kernel }).kernel;
		throw new Error("late boot failure");
	});
	t.after(async () => {
		unsubscribe();
		if (kernel) await kernel.stop().catch(() => undefined);
	});
	await assert.rejects(() => machine.start(), /late boot failure/);
	assert.equal(machine.state, "failed");
	assert.equal(machine.gpu, undefined, "the graphics side is released");
	assert.throws(() => machine.kernel, /not running/);
	assert.ok(kernel, "the kernel had been created before the failure");
	const exited = await Promise.race([
		kernel.exited.then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
	]);
	assert.equal(exited, true, "the created kernel is stopped on a late failure");
});

test("setDisplaySize is what the next program that opens the display gets", async (t) => {
	const machine = await WebMachine.boot({ memoryMiB: 128, display: { width: 64, height: 64 } });
	t.after(() => machine.stop().catch(() => undefined));
	assert.throws(() => machine.setDisplaySize(0, 480), RangeError);
	assert.throws(() => machine.setDisplaySize(640.5, 480), RangeError);
	machine.setDisplaySize(128, 96);

	const process = await machine.spawn("sh", ["-c", "exec 3>/dev/fb0; sleep 20"], { pty: false });
	t.after(() => process.kill());
	for (let turn = 0; turn < 300 && !machine.displayMode; turn++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.equal(machine.displayMode?.width, 128);
	assert.equal(machine.displayMode?.height, 96);
});
