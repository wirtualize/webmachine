import assert from "node:assert/strict";
import test from "node:test";

import type { FrameView } from "@wirtualize/webmachine";

import { FrameDamageTracker, WebGpuPresenter } from "../src/present-webgpu.ts";

function frame(width: number, height: number, fill = 7): FrameView {
	const stride = width * 4;
	const data = new Uint8Array(stride * height);
	data.fill(fill);
	return { width, height, stride, format: "xrgb8888", data, modeSeq: 1 };
}

/** A frame with a stride wider than width * 4 (row padding). */
function paddedFrame(width: number, height: number, stride: number, fill = 7): FrameView {
	const data = new Uint8Array(stride * height);
	data.fill(fill);
	return { width, height, stride, format: "xrgb8888", data, modeSeq: 1 };
}

/** A frame whose last row stops after the last pixel, as `frame-view.ts` allows. */
function truncatedFrame(width: number, height: number, fill = 7): FrameView {
	const stride = width * 4;
	const data = new Uint8Array(stride * (height - 1) + width * 4);
	data.fill(fill);
	return { width, height, stride, format: "xrgb8888", data, modeSeq: 1 };
}

/** Write one pixel in the guest's little-endian B, G, R, X order. */
function setPixel(view: FrameView, x: number, y: number, b: number, g: number, r: number, a = 0): void {
	const offset = y * view.stride + x * 4;
	view.data[offset] = b;
	view.data[offset + 1] = g;
	view.data[offset + 2] = r;
	view.data[offset + 3] = a;
}

/** A deterministic per-pixel pattern so a sub-rectangle can be checked exactly. */
function patternFrame(width: number, height: number): FrameView {
	const stride = width * 4;
	const data = new Uint8Array(stride * height);
	const view: FrameView = { width, height, stride, format: "xrgb8888", data, modeSeq: 1 };
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) setPixel(view, x, y, (x * 11 + y) & 0xff, (y * 3) & 0xff, (x * 7 + y * 13) & 0xff);
	}
	return view;
}

test("damage tracker uploads the first frame and skips identical bytes", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(4, 3);

	assert.deepEqual(tracker.inspect(view), { kind: "full", reason: "first-frame" });
	tracker.commit(view);

	assert.deepEqual(tracker.inspect(view), { kind: "none" });
	// The guest writes into the same memory; an equal copy is also unchanged.
	assert.deepEqual(tracker.inspect(frame(4, 3)), { kind: "none" });
	assert.equal(tracker.differs(view), false);
});

test("damage tracker detects one changed byte and size changes", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(8, 8);
	tracker.commit(view);

	view.data[5] = 8;
	assert.equal(tracker.differs(view), true, "a single byte is damage");
	assert.deepEqual(tracker.inspect(view), { kind: "partial", rect: { x: 1, y: 0, width: 1, height: 1 } });

	tracker.commit(view);
	assert.deepEqual(tracker.inspect(view), { kind: "none" });
	assert.deepEqual(tracker.inspect(frame(8, 7)), { kind: "full", reason: "resize" }, "height changed");
	assert.deepEqual(tracker.inspect(frame(9, 8)), { kind: "full", reason: "resize" }, "width changed");
});

test("damage tracker reset forces the next frame to upload", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(8, 8);
	tracker.commit(view);
	assert.deepEqual(tracker.inspect(view), { kind: "none" });

	tracker.reset();
	assert.deepEqual(tracker.inspect(view), { kind: "full", reason: "first-frame" });
});

test("damage tracker bounds a moving block by the union of both positions", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(16, 16);
	tracker.commit(view);

	const block = (x: number, y: number): void => {
		for (let row = 0; row < 2; row++) {
			for (let column = 0; column < 2; column++) setPixel(view, x + column, y + row, 1, 2, 3);
		}
	};
	// The guest repaints the old position (it is background again) and the new
	// one, so both areas differ from the previous upload.
	block(2, 3);
	block(10, 9);
	assert.deepEqual(tracker.inspect(view), { kind: "partial", rect: { x: 2, y: 3, width: 10, height: 8 } });

	// Only the new block differs once that frame is the baseline.
	tracker.commit(view);
	for (let row = 0; row < 2; row++) {
		for (let column = 0; column < 2; column++) setPixel(view, 2 + column, 3 + row, 7, 7, 7);
	}
	block(3, 4);
	assert.deepEqual(tracker.inspect(view), { kind: "partial", rect: { x: 2, y: 3, width: 3, height: 3 } });
});

test("damage tracker uploads the whole frame for a large change", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(8, 8);
	tracker.commit(view);

	// 7x5 = 35 of 64 pixels is past the full-upload threshold.
	for (let y = 0; y < 5; y++) {
		for (let x = 1; x < 8; x++) setPixel(view, x, y, 9, 9, 9);
	}
	assert.deepEqual(tracker.inspect(view), { kind: "full", reason: "large" });

	// A frame that changed everywhere also takes the whole-frame path.
	view.data.fill(0);
	assert.deepEqual(tracker.inspect(view), { kind: "full", reason: "large" });
});

test("damage tracker ignores row padding and never reads past a truncated view", () => {
	const padded = paddedFrame(4, 4, 20);
	const tracker = new FrameDamageTracker();
	tracker.commit(padded);

	// Byte 17 of the first row is padding (width * 4 = 16): writeTexture never
	// reads it.
	padded.data[17] = 99;
	assert.deepEqual(tracker.inspect(padded), { kind: "none" }, "padding is not part of the image");
	assert.deepEqual(tracker.inspect(frame(4, 4)), { kind: "full", reason: "resize" }, "stride changed");

	const short = truncatedFrame(4, 4);
	const shortTracker = new FrameDamageTracker();
	shortTracker.commit(short);
	setPixel(short, 3, 3, 4, 5, 6);
	assert.deepEqual(shortTracker.inspect(short), {
		kind: "partial",
		rect: { x: 3, y: 3, width: 1, height: 1 },
	});
	// The last row has exactly width * 4 bytes; the scan must not touch more.
	assert.equal(short.data.byteLength, short.stride * 3 + 4 * 4);
});

test("damage tracker falls back to a full frame when a sub-rect is not expressible", () => {
	// A stride that is not a whole number of pixels cannot be a partial write:
	// the row start of the sub-rectangle would not be texel-aligned.
	const odd = paddedFrame(4, 3, 18);
	const tracker = new FrameDamageTracker();
	tracker.commit(odd);
	setPixel(odd, 1, 1, 1, 1, 1);
	assert.deepEqual(tracker.inspect(odd), { kind: "full", reason: "layout" });

	// A view shorter than stride * (height - 1) + width * 4 cannot be compared
	// or uploaded safely.
	const short = { ...frame(4, 3), data: new Uint8Array(40) };
	const shortTracker = new FrameDamageTracker();
	shortTracker.commit(frame(4, 3));
	assert.deepEqual(shortTracker.inspect(short), { kind: "full", reason: "short-view" });
});

test("a partial upload carries exactly the sub-rectangle rows", async (t) => {
	const recording = recordingGpu();
	installFakeGlobals(t, recording);
	const presenter = await WebGpuPresenter.create(recording.canvas);
	assert.ok(presenter);
	t.after(() => presenter?.destroy());

	const view = patternFrame(8, 6);
	presenter.present(view, { full: true });
	assert.equal(recording.uploads().length, 1, "the forced baseline is a whole-frame upload");
	recording.clear();

	// Change a 3x2 rectangle at (2, 3) and present it.
	for (let y = 3; y < 5; y++) {
		for (let x = 2; x < 5; x++) setPixel(view, x, y, x, y, x + y);
	}
	presenter.present(view);

	const uploads = recording.uploads();
	assert.equal(uploads.length, 1);
	const upload = uploads[0]!;
	assert.deepEqual(upload.origin, { x: 2, y: 3 });
	assert.deepEqual(upload.size, { width: 3, height: 2 });
	assert.equal(upload.bytesPerRow, view.stride, "rows keep the frame stride");
	assert.equal(upload.rowsPerImage, 2);
	// The data starts at the rectangle's first pixel. Row n of the upload is
	// row y + n of the view, and only the first width * 4 bytes of each
	// `bytesPerRow` segment are written; the rest of the subarray is not read.
	const firstRow = view.data.subarray(3 * view.stride + 2 * 4, 3 * view.stride + 2 * 4 + 3 * 4);
	const secondRow = view.data.subarray(4 * view.stride + 2 * 4, 4 * view.stride + 2 * 4 + 3 * 4);
	assert.deepEqual(upload.data.subarray(0, 3 * 4), firstRow);
	assert.deepEqual(upload.data.subarray(view.stride, view.stride + 3 * 4), secondRow);
	assert.equal(upload.data.byteLength, view.data.byteLength - (3 * view.stride + 2 * 4));
	assert.deepEqual(presenter.stats.lastUploadRect, { x: 2, y: 3, width: 3, height: 2 });
	assert.equal(presenter.stats.lastUploadPixels, 6);
});

test("present skips the upload and still draws an unchanged frame", async (t) => {
	const recording = recordingGpu();
	installFakeGlobals(t, recording);
	const presenter = await WebGpuPresenter.create(recording.canvas);
	assert.ok(presenter);
	t.after(() => presenter?.destroy());

	const view = frame(4, 3);
	presenter.present(view);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 1, uploads: 1, skipped: 0 },
	);
	assert.equal(recording.draws(), 1);

	presenter.present(view);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 2, uploads: 1, skipped: 1 },
		"the second identical frame reuses the uploaded texture",
	);
	assert.equal(recording.uploads().length, 1, "queue.writeTexture ran once");
	assert.equal(recording.draws(), 2, "both frames were drawn");

	// One changed pixel: a 1x1 partial upload at the right origin.
	view.data[5] = 8;
	presenter.present(view);
	assert.deepEqual(
		{
			uploads: presenter.stats.uploads,
			partial: presenter.stats.partialUploads,
			skipped: presenter.stats.skippedUploads,
			uploadedPixels: presenter.stats.uploadedPixels,
			presentedPixels: presenter.stats.presentedPixels,
		},
		{ uploads: 2, partial: 1, skipped: 1, uploadedPixels: 4 * 3 + 1, presentedPixels: 4 * 3 * 3 },
	);
	const pixel = recording.uploads()[1]!;
	assert.deepEqual(pixel.origin, { x: 1, y: 0 });
	assert.deepEqual(pixel.size, { width: 1, height: 1 });
	assert.equal(pixel.bytesPerRow, view.stride);

	const resized = frame(6, 3);
	presenter.present(resized);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 4, uploads: 3, skipped: 1 },
		"a resize uploads into the new texture",
	);
	assert.deepEqual(presenter.stats.lastUploadRect, { x: 0, y: 0, width: 6, height: 3 });
	assert.equal(recording.uploads().length, 3);
});

test("a forced full upload bypasses the damage scan", async (t) => {
	const recording = recordingGpu();
	installFakeGlobals(t, recording);
	const presenter = await WebGpuPresenter.create(recording.canvas);
	assert.ok(presenter);
	t.after(() => presenter?.destroy());

	const view = frame(8, 8);
	presenter.present(view, { full: true });
	presenter.present(view, { full: true });
	assert.equal(recording.uploads().length, 2);
	assert.equal(presenter.stats.partialUploads, 0);
	assert.equal(presenter.stats.uploadedPixels, 8 * 8 * 2);
	assert.equal(presenter.stats.damageMs, 0, "no damage scan ran");
	assert.deepEqual(recording.uploads()[1]!.origin, undefined, "whole-frame uploads carry no origin");
});

interface RecordedUpload {
	origin: { x: number; y: number } | undefined;
	size: { width: number; height: number };
	bytesPerRow: number;
	rowsPerImage: number;
	data: Uint8Array;
}

interface RecordingGpu {
	gpu: { requestAdapter(): Promise<unknown>; getPreferredCanvasFormat(): GPUTextureFormat };
	canvas: HTMLCanvasElement;
	uploads(): RecordedUpload[];
	clear(): void;
	draws(): number;
}

/**
 * A structurally valid GPUDevice for `present()`: it records every
 * `writeTexture` (destination, layout, size and a copy of the bytes) and
 * counts draws, and never touches a real adapter. The presenter's shader,
 * bind group and pipeline calls are accepted as opaque values.
 */
function recordingGpu(): RecordingGpu {
	const uploads: RecordedUpload[] = [];
	let draws = 0;
	const pass = {
		setPipeline() {},
		setBindGroup() {},
		draw() {
			draws++;
		},
		end() {},
	};
	const encoder = {
		beginRenderPass() {
			return pass;
		},
		finish() {
			return {};
		},
	};
	const texture = { destroy() {}, createView: () => ({}) };
	const queue = {
		writeTexture(
			destination: { origin?: { x: number; y: number } },
			data: ArrayBufferView,
			layout: { bytesPerRow?: number; rowsPerImage?: number },
			size: { width: number; height: number },
		) {
			const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
			uploads.push({
				origin: destination.origin ? { ...destination.origin } : undefined,
				size: { ...size },
				bytesPerRow: layout.bytesPerRow ?? 0,
				rowsPerImage: layout.rowsPerImage ?? 0,
				data: bytes,
			});
		},
		submit() {},
	};
	const device = {
		limits: { maxTextureDimension2D: 8192 },
		lost: new Promise<never>(() => {}),
		queue,
		createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
		createBindGroupLayout: () => ({}),
		createPipelineLayout: () => ({}),
		createRenderPipelineAsync: async () => ({}),
		createSampler: () => ({}),
		createTexture: () => texture,
		createBindGroup: () => ({}),
		createCommandEncoder: () => encoder,
		destroy() {},
	};
	const adapter = { info: {}, isFallbackAdapter: false, requestDevice: async () => device };
	const context = { configure() {}, unconfigure() {}, getCurrentTexture: () => texture };
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => context,
	} as unknown as HTMLCanvasElement;
	return {
		gpu: {
			requestAdapter: async () => adapter,
			getPreferredCanvasFormat: () => "bgra8unorm",
		},
		canvas,
		uploads: () => uploads,
		clear: () => {
			uploads.length = 0;
		},
		draws: () => draws,
	};
}

/** Install the WebGPU globals `WebGpuPresenter.create()` reads, and undo them. */
function installFakeGlobals(t: { after(fn: () => void): void }, recording: RecordingGpu): void {
	const constants = globalThis as unknown as Record<string, unknown>;
	const originalUsage = constants.GPUTextureUsage;
	const originalStage = constants.GPUShaderStage;
	const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	constants.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 8 };
	constants.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
	Object.defineProperty(globalThis, "navigator", { value: { gpu: recording.gpu }, configurable: true });
	t.after(() => {
		if (originalUsage === undefined) delete constants.GPUTextureUsage;
		else constants.GPUTextureUsage = originalUsage;
		if (originalStage === undefined) delete constants.GPUShaderStage;
		else constants.GPUShaderStage = originalStage;
		if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
		else delete (globalThis as { navigator?: unknown }).navigator;
	});
}
