import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { WebMachine } from "../dist/index.js";
import { boundVirtioGpuCommand } from "../dist/gpu-guard.js";
import {
	guardWorkerGpuSource,
	installBlobKernelWorkerGuard,
	withKernelWorkerGuard,
	workerGuardTransformCount,
} from "../dist/worker-gpu-guard.js";

const require = createRequire(import.meta.url);

function command(type: number, width: number, height: number, depth = 1): Uint8Array {
	const transfer = type === 517 || type === 518;
	const cmd = new Uint8Array(transfer ? 72 : 48);
	const dv = new DataView(cmd.buffer);
	dv.setUint32(0, type, true);
	if (transfer) {
		dv.setUint32(36, width, true);
		dv.setUint32(40, height, true);
		dv.setUint32(44, depth, true);
	} else if (type === 516) {
		dv.setUint32(40, width, true);
		dv.setUint32(44, height, true);
	} else {
		dv.setUint32(32, width, true);
		dv.setUint32(36, height, true);
	}
	return cmd;
}

function dimensions(cmd: Uint8Array): [number, number] | [number, number, number] {
	const dv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength);
	const type = dv.getUint32(0, true);
	if (type === 517 || type === 518) {
		return [dv.getUint32(36, true), dv.getUint32(40, true), dv.getUint32(44, true)];
	}
	return type === 516
		? [dv.getUint32(40, true), dv.getUint32(44, true)]
		: [dv.getUint32(32, true), dv.getUint32(36, true)];
}

/** A minimal worker script with Unkernel's exact virtio-gpu drain pattern. */
const FAKE_WORKER = `/*unkernel-worker:node*/
globalThis.__wmTestResult = null;
globalThis.__wmTestSeen = [];
class FakeVirtioGpu {
	stats = { commands: 0 };
	#stalled = false;
	notify(e) {
		if (e.index === 1) return;
		this.#drain(e);
	}
	#drain(e) {
		for (; !this.#stalled;) {
			let t = e.pop();
			if (!t) return;
			let n=e.read(t);this.stats.commands++;
			globalThis.__wmTestSeen.push(n);
		}
	}
}
const queue = { index: 0, pop: (() => { let first = true; return () => first ? (first = false, "chain") : null; })(), read: () => globalThis.__wmTestCommand };
new FakeVirtioGpu().notify(queue);
globalThis.__wmTestResult = globalThis.__wmTestSeen[0];
`;

test("worker source guard rewrites the pinned Unkernel worker scripts", async () => {
	const webPath = require.resolve("unkernel/web");
	const nodePath = join(dirname(require.resolve("unkernel")), "_chunks", "node.mjs");
	const webSource = await readFile(webPath, "utf8");
	const nodeWorkerSource = await readFile(nodePath, "utf8");
	for (const source of [webSource, nodeWorkerSource]) {
		const guarded = guardWorkerGpuSource(source);
		assert.notEqual(guarded, source);
		assert.match(guarded, /__wmBoundVirtioGpuCommand\([A-Za-z_$][\w$]*\.read\(/);
		assert.match(guarded, /function __wmBoundVirtioGpuCommand\(cmd\)/);
		assert.equal(guardWorkerGpuSource(guarded), guarded, "idempotent");
	}
	assert.equal(guardWorkerGpuSource("/*unkernel-worker:webcpu*/const x = 1;"), "/*unkernel-worker:webcpu*/const x = 1;");
});

test("guarded worker command drain bounds out-of-range commands", () => {
	const guarded = guardWorkerGpuSource(FAKE_WORKER);
	const run = (cmd: Uint8Array) => {
		const g = globalThis as unknown as {
			__wmTestCommand?: Uint8Array;
			__wmTestResult?: Uint8Array | null;
		};
		g.__wmTestCommand = cmd;
		new Function(guarded)();
		return g.__wmTestResult!;
	};
	const bad = command(259, 16384, 16384);
	assert.deepEqual(dimensions(run(bad)), [0, 0]);
	assert.deepEqual(dimensions(bad), [16384, 16384], "the original command is not mutated");
	const bad2d = command(257, 8192, 8192);
	assert.deepEqual(dimensions(run(bad2d)), [0, 0]);
	const bad3d = command(516, 8192, 8192);
	assert.deepEqual(dimensions(run(bad3d)), [0, 0]);
	const good = command(259, 640, 480);
	assert.equal(run(good), good);

	// A zero dimension does not make an oversized other dimension harmless,
	// especially for RESOURCE_CREATE_3D where the backend forwards it.
	for (const type of [516, 257, 259]) {
		const mixedSizes: Array<[number, number]> = [
			[0, 0xffffffff],
			[0xffffffff, 0],
		];
		for (const [w, h] of mixedSizes) {
			const mixed = command(type, w, h);
			assert.deepEqual(dimensions(run(mixed)), [0, 0], `${type} ${w}x${h} is bounded`);
			assert.deepEqual(dimensions(boundVirtioGpuCommand(mixed)), [0, 0], `inline ${type} ${w}x${h} is bounded`);
		}
	}

	// 3D transfers allocate row * nby * depth from the guest box.
	for (const type of [517, 518]) {
		const badBoxes: Array<[number, number, number]> = [
			[16384, 16384, 1],
			[0, 0xffffffff, 1],
			[0xffffffff, 0, 1],
			[1, 1, 0xffffffff],
		];
		for (const [w, h, d] of badBoxes) {
			const badTransfer = command(type, w, h, d);
			assert.deepEqual(dimensions(run(badTransfer)), [0, 0, 0], `${type} ${w}x${h}x${d} is bounded`);
			assert.deepEqual(
				dimensions(boundVirtioGpuCommand(badTransfer)),
				[0, 0, 0],
				`inline ${type} ${w}x${h}x${d} is bounded`,
			);
		}
		const goodTransfer = command(type, 640, 480, 1);
		assert.equal(run(goodTransfer), goodTransfer);
		assert.equal(boundVirtioGpuCommand(goodTransfer), goodTransfer);
	}

	// Without the transform, the same fake worker passes the command through.
	const g = globalThis as unknown as { __wmTestCommand?: Uint8Array; __wmTestResult?: Uint8Array | null };
	g.__wmTestCommand = bad;
	new Function(FAKE_WORKER)();
	assert.deepEqual(dimensions(g.__wmTestResult!), [16384, 16384]);
});

test("the Blob wrapper guards the browser kernel worker source", async () => {
	const restore = installBlobKernelWorkerGuard();
	try {
		const blob = new Blob([FAKE_WORKER], { type: "text/javascript" });
		const text = await blob.text();
		assert.match(text, /__wmBoundVirtioGpuCommand\(/);
		assert.match(text, /function __wmBoundVirtioGpuCommand\(cmd\)/);
	} finally {
		restore();
	}
});

test("the Node Worker wrapper guards an eval kernel worker end to end", async () => {
	const workerScript = `/*unkernel-worker:node*/
const { parentPort } = require("node:worker_threads");
const seen = [];
let pending = null;
class FakeVirtioGpu {
	stats = { commands: 0 };
	#stalled = false;
	notify(e) {
		if (e.index === 1) return;
		this.#drain(e);
	}
	#drain(e) {
		for (; !this.#stalled;) {
			let t = e.pop();
			if (!t) return;
			let n=e.read(t);this.stats.commands++;
			seen.push(n);
		}
	}
}
parentPort.on("message", (cmd) => {
	const queue = { index: 0, pop: () => { const c = pending ?? cmd; pending = null; return c; }, read: (c) => c };
	// A single-command queue: pop returns the command once, then null.
	let popped = false;
	queue.pop = () => { if (popped) return null; popped = true; return cmd; };
	new FakeVirtioGpu().notify(queue);
	const last = seen[seen.length - 1];
	parentPort.postMessage(Array.from(last));
});
`;
	const runWorker = async (cmd: Uint8Array): Promise<number[]> => {
		const worker = new Worker(workerScript, { eval: true });
		try {
			return await new Promise<number[]>((resolve, reject) => {
				worker.once("message", resolve);
				worker.once("error", reject);
				worker.postMessage(cmd);
			});
		} finally {
			await worker.terminate();
		}
	};
	const cmd = command(259, 16384, 16384);
	const withoutGuard = await runWorker(cmd);
	assert.equal(new DataView(Uint8Array.from(withoutGuard).buffer).getUint32(32, true), 16384);

	const guarded = await withKernelWorkerGuard(async () => {
		const worker = new Worker(workerScript, { eval: true });
		try {
			return await new Promise<number[]>((resolve, reject) => {
				worker.once("message", resolve);
				worker.once("error", reject);
				worker.postMessage(command(259, 16384, 16384));
			});
		} finally {
			await worker.terminate();
		}
	});
	assert.equal(new DataView(Uint8Array.from(guarded).buffer).getUint32(32, true), 0);
});

test("a failed guard install does not wedge the queue", async () => {
	let ran = 0;
	await assert.rejects(
		() =>
			withKernelWorkerGuard(
				async () => {
					ran++;
					return 1;
				},
				async () => {
					throw new Error("install failed");
				},
			),
		/install failed/,
	);
	assert.equal(ran, 0, "run is not called when install fails");
	let restored = 0;
	const result = await withKernelWorkerGuard(
		async () => 42,
		async () => () => {
			restored++;
		},
	);
	assert.equal(result, 42);
	assert.equal(restored, 1);
});

test("worker mode with gpu boots with the guarded worker source", async (t) => {
	const before = workerGuardTransformCount();
	const machine = await WebMachine.boot({ memoryMiB: 128, worker: true, gpu: true });
	t.after(() => machine.stop().catch(() => undefined));
	assert.equal(machine.state, "running");
	assert.ok(
		workerGuardTransformCount() > before,
		"worker-mode boot passed the kernel worker source through guardWorkerGpuSource",
	);
	const uname = await machine.exec("uname", ["-m"]);
	assert.match(uname.stdout, /aarch64/);
});
