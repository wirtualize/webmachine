import assert from "node:assert/strict";
import test from "node:test";

import type { MachineGpu, MachineScanout } from "@wirtualize/webmachine";

import {
	MAX_SCANOUT_HEIGHT,
	MAX_SCANOUT_PIXELS,
	MAX_SCANOUT_WIDTH,
	ScanoutPresenter,
	validScanoutSize,
} from "../src/present-scanout.ts";

function setup(scanout: MachineScanout | null) {
	const canvas = { width: 640, height: 480 };
	const context = { globalCompositeOperation: "source-over" };
	const draws: Array<{ force: boolean | undefined }> = [];
	const gpu = {
		scanout,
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
		drawFrame: (_context: unknown, force?: boolean) => {
			draws.push({ force });
			return true;
		},
	} as unknown as MachineGpu;
	const presenter = new ScanoutPresenter(
		canvas as unknown as HTMLCanvasElement,
		context as unknown as CanvasRenderingContext2D,
	);
	return { canvas, presenter, gpu, draws };
}

const frame = (width: number, height: number): MachineScanout => ({ resource: 1, x: 0, y: 0, width, height, seq: 1 });

test("scanout bounds cover 8K UHD but reject guest-forced allocations", () => {
	assert.equal(validScanoutSize(640, 480), true);
	assert.equal(validScanoutSize(7680, 4320), true);
	assert.equal(validScanoutSize(MAX_SCANOUT_WIDTH, MAX_SCANOUT_HEIGHT), false);
	assert.equal(validScanoutSize(MAX_SCANOUT_WIDTH, Math.floor(MAX_SCANOUT_PIXELS / MAX_SCANOUT_WIDTH)), true);
	assert.equal(
		validScanoutSize(MAX_SCANOUT_WIDTH, Math.floor(MAX_SCANOUT_PIXELS / MAX_SCANOUT_WIDTH) + 1),
		false,
	);
	assert.equal(validScanoutSize(MAX_SCANOUT_WIDTH + 1, 64), false);
	assert.equal(validScanoutSize(64, MAX_SCANOUT_HEIGHT + 1), false);
});

test("present resizes the page canvas for a valid guest scanout", () => {
	const { canvas, presenter, gpu, draws } = setup(frame(800, 600));
	assert.equal(presenter.present(gpu), true);
	assert.deepEqual(canvas, { width: 800, height: 600 });
	assert.deepEqual(draws, [{ force: true }]);
	assert.equal(presenter.stats.frames, 1);
});

test("present ignores out-of-range guest scanout sizes without resizing the canvas", () => {
	for (const [width, height] of [
		[16384, 16384],
		[MAX_SCANOUT_WIDTH + 1, 480],
		[640, MAX_SCANOUT_HEIGHT + 1],
		[MAX_SCANOUT_WIDTH, MAX_SCANOUT_HEIGHT],
		[0, 480],
		[640, -1],
		[640.5, 480],
		[NaN, 480],
		[Number.MAX_SAFE_INTEGER, 480],
	] as const) {
		const { canvas, presenter, gpu, draws } = setup(frame(width, height));
		assert.equal(presenter.present(gpu), false, `${width}x${height} must be ignored`);
		assert.deepEqual(canvas, { width: 640, height: 480 }, `${width}x${height} must not resize the canvas`);
		assert.equal(draws.length, 0, `${width}x${height} must not draw`);
		assert.equal(presenter.stats.frames, 0);
	}
});

test("a later out-of-range scanout keeps the last valid frame on the canvas", () => {
	const scanout = frame(800, 600);
	const { canvas, presenter, gpu, draws } = setup(scanout);
	assert.equal(presenter.present(gpu), true);
	const oversized = frame(16384, 16384);
	Object.assign(gpu, { scanout: oversized });
	assert.equal(presenter.present(gpu), false);
	assert.deepEqual(canvas, { width: 800, height: 600 });
	assert.equal(draws.length, 1);
	assert.equal(presenter.stats.frames, 1);
});
