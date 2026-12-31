import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { FrameView } from "@wirtualize/webmachine";

import { FrameDamageTracker } from "../src/present-webgpu.ts";
import {
	damageScanBytes,
	damageScanLayout,
	instantiateDamageScan,
	loadDamageScanModule,
} from "../src/damage-scan.ts";

function viewOf(width: number, height: number, stride = width * 4, truncated = false): FrameView {
	const length = truncated ? stride * (height - 1) + width * 4 : stride * height;
	return {
		width,
		height,
		stride,
		format: "xrgb8888",
		data: new Uint8Array(length),
		modeSeq: 1,
	};
}

test("the embedded damage-scan module validates and exports scan", () => {
	const bytes = damageScanBytes();
	assert.ok(bytes.length > 0);
	const module = loadDamageScanModule();
	assert.ok(module, "wasm SIMD module should compile on this engine");
	const scan = instantiateDamageScan(module!, 1);
	assert.equal(typeof scan.scan, "function");
});

test("the embedded damage-scan wasm matches the generator script", () => {
	const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
	const script = join(root, "scripts", "build-damage-scan-wasm.mjs");
	const result = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("wasm and JavaScript damage scans agree on random frames", () => {
	let seed = 0x12345678;
	const random = (): number => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 2 ** 32;
	};
	const wasm = new FrameDamageTracker({ wasm: true });
	const js = new FrameDamageTracker({ wasm: false });
	for (let round = 0; round < 16; round++) {
		const width = 1 + Math.floor(random() * 24);
		const height = 1 + Math.floor(random() * 18);
		const stride = width * 4 + (random() < 0.4 ? 4 * Math.floor(random() * 4) : 0);
		const truncated = random() < 0.3;
		const view = viewOf(width, height, stride, truncated);
		for (let index = 0; index < view.data.length; index++) view.data[index] = Math.floor(random() * 256);

		assert.deepEqual(wasm.inspect(view), js.inspect(view), `round ${round} first frame`);
		wasm.commit(view);
		js.commit(view);
		assert.deepEqual(wasm.inspect(view), { kind: "none" });
		assert.deepEqual(js.inspect(view), { kind: "none" });

		for (let step = 0; step < 8; step++) {
			const changes = 1 + Math.floor(random() * Math.min(8, width * height));
			for (let change = 0; change < changes; change++) {
				const x = Math.floor(random() * width);
				const y = Math.floor(random() * height);
				const at = y * stride + x * 4;
				view.data[at] = (view.data[at]! + 1 + Math.floor(random() * 255)) & 0xff;
			}
			// Row padding is not part of the image and must be ignored. A
			// truncated last row has no padding bytes at all.
			const paddedRows = truncated ? height - 1 : height;
			if (stride > width * 4 && paddedRows > 0 && random() < 0.5) {
				const row = Math.floor(random() * paddedRows);
				view.data[row * stride + width * 4] = view.data[row * stride + width * 4]! ^ 0xff;
			}
			const expected = wasm.inspect(view);
			const actual = js.inspect(view);
			assert.deepEqual(expected, actual, `round ${round} step ${step} ${width}x${height} stride ${stride}`);
			wasm.commit(view);
			js.commit(view);
		}
	}
});

test("wasm scan handles SIMD tails and the truncated last row", () => {
	const tracker = new FrameDamageTracker({ wasm: true });
	const view = viewOf(13, 5, 13 * 4 + 12, true);
	view.data.fill(3);
	tracker.commit(view);
	assert.deepEqual(tracker.inspect(view), { kind: "none" });

	// The last pixel of the truncated last row is still compared.
	view.data[view.data.length - 1] = 9;
	assert.deepEqual(tracker.inspect(view), {
		kind: "partial",
		rect: { x: 12, y: 4, width: 1, height: 1 },
	});
});

test("both scan engines round a fractional full-upload threshold the same way", () => {
	for (const wasm of [true, false]) {
		// 7x7 = 49 pixels, threshold 24.5: a 6x4 = 24 px box is partial, a
		// 5x5 = 25 px box is a whole-frame upload.
		const small = viewOf(7, 7);
		const smallTracker = new FrameDamageTracker({ wasm });
		smallTracker.commit(small);
		for (let y = 0; y < 4; y++) {
			for (let x = 0; x < 6; x++) small.data[(y * 7 + x) * 4] = 1;
		}
		assert.deepEqual(
			smallTracker.inspect(small),
			{ kind: "partial", rect: { x: 0, y: 0, width: 6, height: 4 } },
			`wasm=${wasm}`,
		);

		const large = viewOf(7, 7);
		const largeTracker = new FrameDamageTracker({ wasm });
		largeTracker.commit(large);
		for (let y = 0; y < 5; y++) {
			for (let x = 0; x < 5; x++) large.data[(y * 7 + x) * 4] = 1;
		}
		assert.deepEqual(largeTracker.inspect(large), { kind: "full", reason: "large" }, `wasm=${wasm}`);
	}
});

test("wasm scan memory grows on a mode change and keeps the baseline after reset", () => {
	const tracker = new FrameDamageTracker({ wasm: true });
	const small = viewOf(8, 4);
	small.data.fill(5);
	tracker.commit(small);
	const large = viewOf(320, 240);
	large.data.fill(6);
	assert.deepEqual(tracker.inspect(large), { kind: "full", reason: "resize" });
	tracker.commit(large);
	assert.deepEqual(tracker.inspect(large), { kind: "none" });
	large.data[large.data.length - 1] = 7;
	assert.deepEqual(tracker.inspect(large), {
		kind: "partial",
		rect: { x: 319, y: 239, width: 1, height: 1 },
	});
	tracker.reset();
	assert.deepEqual(tracker.inspect(large), { kind: "full", reason: "first-frame" });
});

test("inspect() returning none does not let commit swap in a stale staged copy", () => {
	const tracker = new FrameDamageTracker({ wasm: true });
	const view = viewOf(8, 8);
	view.data.fill(10);
	tracker.commit(view);

	assert.deepEqual(tracker.inspect(view), { kind: "none" });
	// Mutate in place and commit without an upload: commit must snapshot the
	// current bytes, not the stale copy staged by inspect().
	view.data[0] = 20;
	tracker.commit(view);
	// The committed baseline is now 20, so the old 10 is a real change.
	view.data[0] = 10;
	assert.deepEqual(tracker.inspect(view), {
		kind: "partial",
		rect: { x: 0, y: 0, width: 1, height: 1 },
	});
	// The committed bytes themselves compare unchanged.
	view.data[0] = 20;
	assert.deepEqual(tracker.inspect(view), { kind: "none" });
});

test("tracker reports the engine that actually scanned the last frame", () => {
	const tracker = new FrameDamageTracker({ wasm: true });
	const view = viewOf(8, 8);
	view.data.fill(1);
	tracker.commit(view);
	assert.equal(tracker.engine, undefined, "no scan ran before the first inspect");
	view.data[0] = 2;
	assert.equal(tracker.inspect(view).kind, "partial");
	assert.equal(tracker.engine, "wasm");

	// A stride that is not a whole number of pixels takes the JS fallback even
	// though the wasm module compiled.
	const odd = viewOf(8, 8, 8 * 4 + 2);
	const oddTracker = new FrameDamageTracker({ wasm: true });
	oddTracker.commit(odd);
	odd.data[0] = 1;
	assert.equal(oddTracker.inspect(odd).kind, "full");
	assert.equal(oddTracker.engine, "js");

	const jsTracker = new FrameDamageTracker({ wasm: false });
	const jsView = viewOf(8, 8);
	jsView.data.fill(3);
	jsTracker.commit(jsView);
	jsView.data[0] = 4;
	assert.equal(jsTracker.inspect(jsView).kind, "partial");
	assert.equal(jsTracker.engine, "js");
});

test("allocation failure falls back to the JavaScript scan and reports js", (t) => {
	const original = Object.getOwnPropertyDescriptor(WebAssembly, "Memory");
	let attempts = 0;
	Object.defineProperty(WebAssembly, "Memory", {
		configurable: true,
		writable: true,
		value: function ThrowingMemory() {
			attempts++;
			throw new RangeError("simulated wasm memory allocation failure");
		},
	});
	t.after(() => {
		if (original) Object.defineProperty(WebAssembly, "Memory", original);
	});

	const tracker = new FrameDamageTracker({ wasm: true });
	const view = viewOf(8, 6);
	view.data.fill(4);
	tracker.commit(view);
	assert.ok(attempts > 0, "wasm memory allocation was attempted");
	view.data[3] = 9;
	assert.deepEqual(tracker.inspect(view), {
		kind: "partial",
		rect: { x: 0, y: 0, width: 1, height: 1 },
	});
	assert.equal(tracker.engine, "js");
});

test("damage scan layout uses safe integer math and rejects oversized frames", () => {
	const normal = damageScanLayout(1920 * 1080 * 4);
	assert.ok(normal);
	assert.equal(normal.slotBytes % 16, 0);
	assert.ok(normal.slotBytes >= 1920 * 1080 * 4);
	assert.equal(normal.resultOffset, normal.slotBytes * 2);
	assert.ok(normal.pages >= 1 && normal.pages <= 65536);

	assert.equal(damageScanLayout(0), undefined);
	assert.equal(damageScanLayout(-1), undefined);
	assert.equal(damageScanLayout(Number.NaN), undefined);
	assert.equal(damageScanLayout(Number.POSITIVE_INFINITY), undefined);
	// Values past 2^31 must not wrap through the old 32-bit bitwise rounding.
	assert.equal(damageScanLayout(2 ** 31 + 4), undefined);
	assert.equal(damageScanLayout(Number.MAX_SAFE_INTEGER), undefined);
	assert.equal(damageScanLayout(Number.MAX_SAFE_INTEGER - 7), undefined);
});
