import assert from "node:assert/strict";
import test from "node:test";

import { WebMachine } from "../dist/index.js";
import { createGlContextTracker } from "../dist/gl-contexts.js";
import { boundVirtioGpuCommand, guardVirtioGpu } from "../dist/gpu-guard.js";
import { GpuScanout } from "../dist/scanout.js";

/** Stands in for the WebGL2 context, which Node does not have. */
function fakeContext() {
	let lost = false;
	return {
		isContextLost: () => lost,
		getExtension: (_name?: string) => ({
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
		call: undefined as ((req: unknown) => unknown) | undefined,
		post: undefined as ((req: unknown) => void) | undefined,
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
		options.onDisplay({ ...mode, width: 16384, height: 16384 });
		assert.equal(events.length, gpu ? 1 : 2, "out-of-range display mode is ignored");
	}
});

test("a same-size display source switch fires a display event and advances modeSeq", () => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, gpu: true });
	const mode = { width: 64, height: 64, stride: 256, format: 875713112 };
	let pixels: Uint8Array | null = new Uint8Array(64 * 64 * 4);
	const display = {
		mode,
		pixels: () => pixels,
	};
	const handle = { kernel: { display }, display };
	(machine as unknown as { handle: unknown }).handle = handle;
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
	assert.equal(events.length, 1);
	const firstSeq = machine.frameView()?.modeSeq;
	assert.ok(firstSeq);
	// fb0 -> 3D scanout: pixels become the renderer's null while the mode stays
	// the same size; this is a source switch, not a duplicate page flip.
	pixels = null;
	options.onDisplay({ ...mode });
	assert.equal(events.length, 2, "source switch is a display event");
	assert.equal(machine.frameView(), null);
	// back to the framebuffer at the same size
	pixels = new Uint8Array(64 * 64 * 4);
	options.onDisplay({ ...mode });
	assert.equal(events.length, 3);
	assert.ok((machine.frameView()?.modeSeq ?? 0) > firstSeq!, "frameView.modeSeq advances on source switch");
});

test("a late boot failure stops the kernel, emits one terminal state and settles exited", async (t) => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, display: false });
	const states: string[] = [];
	const exits: unknown[] = [];
	let kernel: { exited: Promise<unknown>; stop(): Promise<unknown> } | undefined;
	machine.on("state", (state) => states.push(state));
	machine.on("exit", (exit) => exits.push(exit));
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
	assert.deepEqual(
		states.filter((state) => state === "stopped" || state === "failed"),
		["failed"],
		"one terminal state emission",
	);
	assert.ok(kernel, "the kernel had been created before the failure");
	const settled = await Promise.race([
		machine.exited,
		new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
	]);
	assert.ok(settled, "machine.exited settles after a late boot failure");
	assert.equal(exits.length, 1, "exit listeners are notified once");
	const exited = await Promise.race([
		kernel.exited.then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
	]);
	assert.equal(exited, true, "the created kernel is stopped on a late failure");
});

test("a late boot failure with gl+gpu releases the GpuScanout and its context", async (t) => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const context = fakeContext();
	let releases = 0;
	const fakeGpu = {
		scanout: null,
		scanoutLost: false,
		stats: {
			presents: 0,
			reads: 0,
			errors: 0,
			glErrors: 0,
			lastError: "",
			contextLost: false,
			losses: 0,
			renewals: 0,
		},
		drawFrame: () => null,
		release() {
			releases++;
			context.getExtension("WEBGL_lose_context")?.loseContext();
		},
	};
	const originalOf = GpuScanout.of;
	GpuScanout.of = (() => fakeGpu) as unknown as typeof GpuScanout.of;
	t.after(() => {
		GpuScanout.of = originalOf;
	});
	const machine = new Ctor({ memoryMiB: 128, display: false, gl: true, gpu: true });
	let kernel: { exited: Promise<unknown>; stop(): Promise<unknown> } | undefined;
	const unsubscribe = machine.on("state", (state) => {
		if (state !== "running") return;
		kernel = (machine as unknown as { kernel: typeof kernel }).kernel;
		throw new Error("late gl+gpu failure");
	});
	try {
		await assert.rejects(() => machine.start(), /late gl\+gpu failure/);
		assert.equal(releases, 1, "GpuScanout.release ran on the failure path");
		assert.equal(context.isContextLost(), true, "the scanout WebGL2 context was lost");
		assert.equal(machine.gpu, undefined, "the graphics handle is dropped");
		assert.throws(() => machine.kernel, /not running/);
		assert.ok(await Promise.race([machine.exited, new Promise((r) => setTimeout(() => r(null), 2_000))]));
	} finally {
		unsubscribe();
		await kernel?.stop().catch(() => undefined);
	}
});

test("a boot failure with a pending disk close does not emit stopped then failed", async () => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, display: false });
	const states: string[] = [];
	const exits: unknown[] = [];
	let kernel: { stop(): Promise<unknown>; exited: Promise<unknown> } | undefined;
	const disk = { persistent: false, store: { close: () => new Promise((done) => setTimeout(done, 40)) } };
	// Pre-seed the SDK-held internal disk (different from spec.dataDisk) so the
	// catch path awaits its close; without the early state flip the kernel's
	// exit fires during that await and emits stopped before failed.
	(machine as unknown as { dataDiskValue: unknown }).dataDiskValue = disk;
	(machine as unknown as { spec: Record<string, unknown> }).spec.dataDisk = {};
	machine.on("state", (state) => states.push(state));
	machine.on("exit", (exit) => exits.push(exit));
	const unsubscribe = machine.on("state", (state) => {
		if (state !== "running") return;
		kernel = (machine as unknown as { kernel: { stop(): Promise<unknown>; exited: Promise<unknown> } }).kernel;
		void kernel.stop();
		throw new Error("late boot failure");
	});
	try {
		await assert.rejects(() => machine.start(), /late boot failure/);
		assert.deepEqual(
			states.filter((state) => state === "stopped" || state === "failed"),
			["failed"],
			"exactly one terminal state",
		);
		assert.equal(exits.length, 1, "exactly one exit notification");
		assert.ok(await Promise.race([machine.exited, new Promise((r) => setTimeout(() => r(null), 2_000))]));
	} finally {
		unsubscribe();
		await kernel?.stop().catch(() => undefined);
	}
});

test("context tracker releases contexts independent of scanout and loses late renewals", async () => {
	const original =
		"data:text/javascript," +
		encodeURIComponent(
			'export default async function(){ return { virgl: { init(gl) { globalThis.__wmGlInit = gl; } } }; }',
		);
	const tracker = createGlContextTracker(original, {
		makeUrl: (source) => `data:text/javascript,${encodeURIComponent(source)}`,
	});
	assert.ok(tracker);
	const mod: { default(opts: object): Promise<{ virgl: { init(gl: unknown): void } }> } = await import(
		tracker.moduleUrl
	);
	try {
		const first = fakeContext();
		const module1 = await mod.default({});
		module1.virgl.init(first);
		assert.equal((globalThis as unknown as { __wmGlInit: unknown }).__wmGlInit, first);
		tracker.release();
		assert.equal(tracker.released, true);
		assert.equal(first.isContextLost(), true, "a tracked context is lost on release");
		// A renewal resolving after release still reaches the wrapper; it must
		// be lost immediately instead of being added to nowhere.
		const late = fakeContext();
		const module2 = await mod.default({});
		module2.virgl.init(late);
		assert.equal(late.isContextLost(), true, "a late renewal context is lost immediately");
	} finally {
		delete (globalThis as unknown as { __wmGlInit?: unknown }).__wmGlInit;
	}
});

test("machine release gives back a tracked context never observed through scanout", () => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, gl: true, gpu: true });
	const tracker = createGlContextTracker("data:text/javascript,export default async()=>({})", {
		makeUrl: (source) => `data:text/javascript,${encodeURIComponent(source)}`,
	})!;
	const context = fakeContext();
	tracker.track(context as unknown as WebGL2RenderingContext);
	(machine as unknown as { glTracker: typeof tracker }).glTracker = tracker;
	(machine as unknown as { releaseResources(): void }).releaseResources();
	assert.equal(context.isContextLost(), true, "machine teardown releases tracker contexts");
});

test("release is terminal: a late renewal getter loses the new context and returns null", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const scanout = GpuScanout.of(handle)!;
	scanout.release();
	const late = (gpu.context = fakeContext());
	gpu.stats.renewals = 1;
	gpu.scanout = shown;
	assert.equal(scanout.scanout, null);
	assert.equal(late.isContextLost(), true);
	scanout.release();
});

test("out-of-range scanout sizes are refused by core before the page or renderer", () => {
	const handle = fakeHandle();
	const { gpu } = handle.gl;
	const calls: unknown[] = [];
	const posts: unknown[] = [];
	Object.assign(gpu, {
		call: (req: unknown) => {
			calls.push(req);
			return { code: 0 };
		},
		post: (req: unknown) => posts.push(req),
	});
	const guarded = gpu as typeof gpu & { call: (req: unknown) => unknown; post: (req: unknown) => void };
	const scanout = GpuScanout.of(handle)!;
	gpu.scanout = { ...shown, width: 16384, height: 16384 };
	assert.equal(scanout.scanout, null);
	assert.equal(scanout.drawFrame(context2d), null);
	const command = (type: number, width: number, height: number) => {
		const cmd = new Uint8Array(48);
		const dv = new DataView(cmd.buffer);
		dv.setUint32(0, type, true);
		if (type === 516) {
			dv.setUint32(40, width, true);
			dv.setUint32(44, height, true);
		} else {
			dv.setUint32(32, width, true);
			dv.setUint32(36, height, true);
		}
		return cmd;
	};
	const badScanout = command(259, 16384, 16384);
	assert.deepEqual(guarded.call({ cmd: badScanout }), { code: 4613 });
	assert.equal(calls.length, 0, "GpuRenderer call did not run");
	assert.equal(gpu.stats.errors, 1);
	guarded.post({ cmd: badScanout });
	assert.equal(posts.length, 0, "GpuRenderer post did not run");
	const badResource = command(516, 8192, 8192);
	assert.deepEqual(guarded.call({ cmd: badResource }), { code: 4613 });
	assert.equal(calls.length, 0);
	const good = command(259, 640, 480);
	assert.deepEqual(guarded.call({ cmd: good }), { code: 0 });
	assert.equal(calls.length, 1);
	guarded.post({ cmd: good });
	assert.equal(posts.length, 1);
});

test("virtio-gpu command guard zeroes out-of-range allocate sizes before processing", () => {
	const command = (type: number, width: number, height: number) => {
		const cmd = new Uint8Array(48);
		const dv = new DataView(cmd.buffer);
		dv.setUint32(0, type, true);
		dv.setUint32(32, width, true);
		dv.setUint32(36, height, true);
		return cmd;
	};
	const bad = command(259, 16384, 16384);
	const bounded = boundVirtioGpuCommand(bad);
	const bdv = new DataView(bounded.buffer, bounded.byteOffset);
	assert.deepEqual([bdv.getUint32(32, true), bdv.getUint32(36, true)], [0, 0]);
	assert.deepEqual([new DataView(bad.buffer).getUint32(32, true), new DataView(bad.buffer).getUint32(36, true)], [
		16384, 16384,
	]);
	const bad2d = command(257, 8192, 8192);
	assert.equal(new DataView(boundVirtioGpuCommand(bad2d).buffer).getUint32(32, true), 0);
	const good = command(259, 640, 480);
	assert.equal(boundVirtioGpuCommand(good), good);

	const seen: Uint8Array[] = [];
	const gpu = {
		scanoutMode: null,
		notify(q: { read(chain: unknown): Uint8Array }) {
			seen.push(q.read({}));
		},
	};
	const handle = { kernel: { gpu } };
	guardVirtioGpu(handle);
	const q = { read: () => bad };
	gpu.notify(q);
	assert.equal(new DataView(seen[0]!.buffer, seen[0]!.byteOffset).getUint32(32, true), 0);
	const qGood = { read: () => good };
	gpu.notify(qGood);
	assert.equal(seen[1], good);
});

test("frame and readFrame refuse out-of-range modes before the backend allocates", async () => {
	const Ctor = WebMachine as unknown as new (spec: Record<string, unknown>) => WebMachine;
	const machine = new Ctor({ memoryMiB: 128, display: true });
	let reads = 0;
	let mode = { width: 16384, height: 16384, stride: 16384 * 4, format: 875713112 };
	let pixels: Uint8Array | null = new Uint8Array(4);
	const display = {
		get mode() {
			return mode;
		},
		pixels: () => pixels,
	};
	const handle = {
		kernel: { display },
		get display() {
			return display;
		},
		frame: () => {
			reads++;
			return { width: 16384, height: 16384, data: new Uint8ClampedArray(4) };
		},
		readFrame: async () => {
			reads++;
			return { width: 16384, height: 16384, data: new Uint8ClampedArray(4) };
		},
	};
	(machine as unknown as { handle: unknown }).handle = handle;
	assert.equal(machine.frame(), null);
	assert.equal(await machine.readFrame(), null);
	assert.equal(machine.frameView(), null);
	assert.equal(reads, 0, "no backend framebuffer read ran for an oversized mode");

	mode = { width: 64, height: 64, stride: 256, format: 875713112 };
	pixels = new Uint8Array(64 * 64 * 4);
	const valid = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) };
	Object.assign(handle, {
		frame: () => {
			reads++;
			return valid;
		},
		readFrame: async () => {
			reads++;
			return valid;
		},
	});
	assert.equal(machine.frame()?.width, 64);
	assert.equal((await machine.readFrame())?.height, 64);
	assert.equal(machine.frameView()?.width, 64);
	assert.equal(reads, 2);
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
