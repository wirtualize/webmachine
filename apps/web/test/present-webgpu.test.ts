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

test("damage tracker uploads the first frame and skips identical bytes", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(4, 3);

	assert.equal(tracker.differs(view), true, "the first frame has no baseline");
	tracker.commit(view);

	assert.equal(tracker.differs(view), false);
	// The guest writes into the same memory; an equal copy is also unchanged.
	assert.equal(tracker.differs(frame(4, 3)), false);
});

test("damage tracker detects one changed byte and size changes", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(4, 3);
	tracker.commit(view);

	view.data[5] = 8;
	assert.equal(tracker.differs(view), true, "a single byte is damage");

	tracker.commit(view);
	assert.equal(tracker.differs(view), false);
	assert.equal(tracker.differs(frame(4, 2)), true, "height changed");
	assert.equal(tracker.differs(frame(5, 3)), true, "width changed");
});

test("damage tracker reset forces the next frame to upload", () => {
	const tracker = new FrameDamageTracker();
	const view = frame(4, 3);
	tracker.commit(view);
	assert.equal(tracker.differs(view), false);

	tracker.reset();
	assert.equal(tracker.differs(view), true);
});

interface FakeGpu {
	gpu: { requestAdapter(): Promise<unknown>; getPreferredCanvasFormat(): GPUTextureFormat };
	canvas: HTMLCanvasElement;
	uploads(): number;
	draws(): number;
}

/**
 * A structurally valid GPUDevice for `present()`: it counts `writeTexture`
 * calls and draws, and never touches a real adapter. The presenter's shader,
 * bind group and pipeline calls are accepted as opaque values.
 */
function fakeGpu(): FakeGpu {
	let uploads = 0;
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
		writeTexture() {
			uploads++;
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
		draws: () => draws,
	};
}

test("present skips the upload and still draws an unchanged frame", async (t) => {
	const constants = globalThis as unknown as Record<string, unknown>;
	const originalUsage = constants.GPUTextureUsage;
	const originalStage = constants.GPUShaderStage;
	const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

	const fake = fakeGpu();
	constants.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 8 };
	constants.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
	Object.defineProperty(globalThis, "navigator", { value: { gpu: fake.gpu }, configurable: true });
	t.after(() => {
		if (originalUsage === undefined) delete constants.GPUTextureUsage;
		else constants.GPUTextureUsage = originalUsage;
		if (originalStage === undefined) delete constants.GPUShaderStage;
		else constants.GPUShaderStage = originalStage;
		if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
		else delete (globalThis as { navigator?: unknown }).navigator;
	});

	const presenter = await WebGpuPresenter.create(fake.canvas);
	assert.ok(presenter);
	t.after(() => presenter?.destroy());

	const view = frame(4, 3);
	presenter.present(view);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 1, uploads: 1, skipped: 0 },
	);

	presenter.present(view);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 2, uploads: 1, skipped: 1 },
		"the second identical frame reuses the uploaded texture",
	);
	assert.equal(fake.uploads(), 1, "queue.writeTexture ran once");
	assert.equal(fake.draws(), 2, "both frames were drawn");

	view.data[5] = 8;
	presenter.present(view);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 3, uploads: 2, skipped: 1 },
		"a one-byte change is uploaded again",
	);
	assert.equal(fake.uploads(), 2);

	const resized = frame(6, 3);
	presenter.present(resized);
	assert.deepEqual(
		{ frames: presenter.stats.frames, uploads: presenter.stats.uploads, skipped: presenter.stats.skippedUploads },
		{ frames: 4, uploads: 3, skipped: 1 },
		"a resize uploads into the new texture",
	);
	assert.equal(fake.uploads(), 3);
});
