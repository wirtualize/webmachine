/**
 * WebGPU presentation of the guest framebuffer.
 *
 * The guest writes XRGB8888 pixels into kernel memory. `FrameView` lends us a
 * view of those bytes; we upload it as `bgra8unorm` (no CPU swizzle), then
 * draw a full-screen triangle that samples the texture and forces alpha to 1
 * (the guest's X byte is not alpha). That is the whole per-frame cost. A
 * frame whose bytes match the previous upload reuses the texture and only
 * draws.
 *
 * Verification never uses `page.screenshot()`: headless Chromium with
 * SwiftShader can composite a WebGPU canvas as blank (or destroy the device at
 * `getCurrentTexture()`). `verify()` renders the same upload + shader into an
 * offscreen `rgba8unorm` texture and copies it back with
 * `copyTextureToBuffer`, which works in software.
 *
 * Everything here is presentation only. It does not accelerate guest OpenGL,
 * Vulkan or the emulated CPU.
 */

import type { FrameView } from "@wirtualize/webmachine";

const SHADER = /* wgsl */ `
struct VertexOut {
  @builtin(position) position: vec4f,
};

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  // One triangle that covers the viewport: (-1,-1), (3,-1), (-1,3).
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var out: VertexOut;
  out.position = vec4f(corners[index], 0.0, 1.0);
  return out;
}

@fragment
fn fs(@builtin(position) position: vec4f) -> @location(0) vec4f {
  // The target is exactly the guest mode, so one target pixel is one texel.
  // Nearest sampling at a pixel centre selects that texel; no scaling blur.
  let dim = vec2f(textureDimensions(src));
  let uv = position.xy / dim;
  let texel = textureSampleLevel(src, srcSampler, uv, 0.0);
  return vec4f(texel.rgb, 1.0);
}
`;

export interface WebGpuAdapterReport {
	vendor?: string;
	architecture?: string;
	device?: string;
	description?: string;
	fallback: boolean;
}

export interface WebGpuPresenterStats {
	/** Successful `present()` calls. */
	frames: number;
	/** Frames whose pixels reached `queue.writeTexture`. */
	uploads: number;
	/** Frames drawn from the previous upload because every byte was unchanged. */
	skippedUploads: number;
	/** CPU time in `queue.writeTexture`, last frame and since creation. */
	lastUploadMs: number;
	uploadMs: number;
	/** CPU time in encode + `queue.submit`, last frame and since creation. */
	lastDrawMs: number;
	drawMs: number;
	/**
	 * Frames whose presentation threw and were skipped. The app falls back to
	 * 2D on the first failure; this stays at 0 on a healthy path.
	 */
	dropped: number;
}

export interface WebGpuPresenterOptions {
	/** Called once when the GPU device is lost or destroyed. The app falls back. */
	onLost?: (reason: string) => void;
}

interface AdapterInfoLike {
	vendor?: string;
	architecture?: string;
	device?: string;
	description?: string;
}

/**
 * Remembers the last frame uploaded to the GPU so an unchanged guest frame
 * does not repeat a full `writeTexture`.
 *
 * `FrameView.data` aliases guest memory and is overwritten in place, so the
 * previous frame must be copied. Comparison covers the whole view (padding
 * included): a byte that differs anywhere is damage.
 */
export class FrameDamageTracker {
	private width = 0;
	private height = 0;
	private stride = 0;
	private pixels: Uint8Array | undefined;

	/** True when `view` has not been uploaded yet or its bytes changed. */
	differs(view: FrameView): boolean {
		if (view.width !== this.width || view.height !== this.height || view.stride !== this.stride) return true;
		const previous = this.pixels;
		if (!previous || previous.byteLength !== view.data.byteLength) return true;
		return !sameBytes(previous, view.data);
	}

	/** Snapshot `view` as the new baseline after a successful upload. */
	commit(view: FrameView): void {
		let copy = this.pixels;
		if (!copy || copy.byteLength !== view.data.byteLength) copy = new Uint8Array(view.data.byteLength);
		copy.set(view.data);
		this.pixels = copy;
		this.width = view.width;
		this.height = view.height;
		this.stride = view.stride;
	}

	/** Drop the baseline; the next frame always uploads. */
	reset(): void {
		this.pixels = undefined;
		this.width = 0;
		this.height = 0;
		this.stride = 0;
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	const length = a.byteLength;
	if (length !== b.byteLength) return false;
	// Frames are XRGB words and normally word-aligned; compare four bytes at a
	// time and fall back to bytes when a view is not.
	if ((a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0 && (length & 3) === 0) {
		const left = new Uint32Array(a.buffer, a.byteOffset, length >>> 2);
		const right = new Uint32Array(b.buffer, b.byteOffset, length >>> 2);
		for (let index = 0; index < left.length; index++) {
			if (left[index] !== right[index]) return false;
		}
		return true;
	}
	for (let index = 0; index < length; index++) {
		if (a[index] !== b[index]) return false;
	}
	return true;
}

/**
 * One WebGPU device, one canvas, one source texture per guest mode.
 *
 * Not thread-safe and not meant to be shared: create one presenter per canvas.
 * `present()` must be called from the same turn as `frameView()` because the
 * view aliases guest memory.
 */
export class WebGpuPresenter {
	static async create(
		canvas: HTMLCanvasElement,
		options: WebGpuPresenterOptions = {},
	): Promise<WebGpuPresenter | null> {
		const gpu = navigator.gpu;
		if (!gpu) return null;

		let adapter: GPUAdapter | null;
		try {
			adapter = await gpu.requestAdapter();
		} catch {
			return null;
		}
		if (!adapter) return null;

		let device: GPUDevice;
		try {
			device = await adapter.requestDevice();
		} catch {
			return null;
		}

		const presenter = new WebGpuPresenter(canvas, device, adapter, gpu.getPreferredCanvasFormat(), options);
		try {
			await presenter.initialize();
		} catch (error) {
			presenter.destroy();
			throw error;
		}
		return presenter;
	}

	readonly format: GPUTextureFormat;
	readonly adapter: WebGpuAdapterReport;
	readonly stats: WebGpuPresenterStats = {
		frames: 0,
		uploads: 0,
		skippedUploads: 0,
		lastUploadMs: 0,
		uploadMs: 0,
		lastDrawMs: 0,
		drawMs: 0,
		dropped: 0,
	};

	private readonly canvas: HTMLCanvasElement;
	private readonly device: GPUDevice;
	private readonly options: WebGpuPresenterOptions;
	private context!: GPUCanvasContext;
	private pipeline!: GPURenderPipeline;
	private verifyPipeline!: GPURenderPipeline;
	private sampler!: GPUSampler;
	private bindGroupLayout!: GPUBindGroupLayout;
	private bindGroup!: GPUBindGroup;
	private source: GPUTexture | undefined;
	private sourceWidth = 0;
	private sourceHeight = 0;
	private readonly damage = new FrameDamageTracker();
	private offscreenTarget: GPUTexture | undefined;
	private destroyed = false;
	private lostReason: string | undefined;
	/** True after the first successful `present()`. */
	active = false;
	/** False when the canvas rejected COPY_SRC; offscreen verification still works. */
	swapchainCopy = true;

	private constructor(
		canvas: HTMLCanvasElement,
		device: GPUDevice,
		adapter: GPUAdapter,
		format: GPUTextureFormat,
		options: WebGpuPresenterOptions,
	) {
		this.canvas = canvas;
		this.device = device;
		this.format = format;
		this.options = options;
		this.adapter = reportAdapter(adapter);
		void device.lost.then((info) => {
			if (this.destroyed) return;
			this.lostReason = info.reason || info.message || "device lost";
			this.options.onLost?.(this.lostReason);
		});
	}

	get lost(): string | undefined {
		return this.lostReason;
	}

	/** The raw device, for a test that needs to force the device-loss path. */
	get gpuDevice(): GPUDevice {
		return this.device;
	}

	private async initialize(): Promise<void> {
		const context = this.canvas.getContext("webgpu");
		if (!context) throw new Error("canvas.getContext('webgpu') returned null");
		this.context = context;
		const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
		try {
			this.context.configure({ device: this.device, format: this.format, usage, alphaMode: "opaque" });
		} catch {
			// Some implementations reject COPY_SRC on a canvas; presentation is
			// still valid, only swapchain readback is unavailable.
			this.swapchainCopy = false;
			this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
		}

		const module = this.device.createShaderModule({ label: "wm-display", code: SHADER });
		const info = await module.getCompilationInfo?.();
		const error = info?.messages.find((message) => message.type === "error");
		if (error) throw new Error(`WGSL compile error: ${error.message}`);

		this.bindGroupLayout = this.device.createBindGroupLayout({
			label: "wm-display",
			entries: [
				{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
				{ binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
			],
		});
		const layout = this.device.createPipelineLayout({
			label: "wm-display",
			bindGroupLayouts: [this.bindGroupLayout],
		});

		this.pipeline = await this.device.createRenderPipelineAsync({
			label: "wm-display",
			layout,
			vertex: { module, entryPoint: "vs" },
			fragment: { module, entryPoint: "fs", targets: [{ format: this.format }] },
			primitive: { topology: "triangle-list" },
		});
		this.verifyPipeline =
			this.format === "rgba8unorm"
				? this.pipeline
				: await this.device.createRenderPipelineAsync({
						label: "wm-display-verify",
						layout,
						vertex: { module, entryPoint: "vs" },
						fragment: { module, entryPoint: "fs", targets: [{ format: "rgba8unorm" }] },
						primitive: { topology: "triangle-list" },
					});
		this.sampler = this.device.createSampler({
			label: "wm-display",
			magFilter: "nearest",
			minFilter: "nearest",
			mipmapFilter: "nearest",
			addressModeU: "clamp-to-edge",
			addressModeV: "clamp-to-edge",
		});
	}

	/** Match the source texture and canvas backing store to the guest mode. */
	resize(width: number, height: number): void {
		if (width <= 0 || height <= 0) throw new RangeError(`invalid display size ${width}x${height}`);
		if (width === this.sourceWidth && height === this.sourceHeight) return;
		const max = this.device.limits.maxTextureDimension2D;
		if (width > max || height > max) throw new RangeError(`display ${width}x${height} exceeds WebGPU limit ${max}`);
		// A new texture starts undefined; the next frame must upload even if its
		// bytes happen to match the previous mode.
		this.damage.reset();
		this.source?.destroy();
		this.offscreenTarget?.destroy();
		this.offscreenTarget = undefined;
		this.source = this.device.createTexture({
			label: "wm-display-source",
			size: { width, height },
			format: "bgra8unorm",
			usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
		});
		this.sourceWidth = width;
		this.sourceHeight = height;
		this.bindGroup = this.device.createBindGroup({
			label: "wm-display",
			layout: this.bindGroupLayout,
			entries: [
				{ binding: 0, resource: this.source.createView() },
				{ binding: 1, resource: this.sampler },
			],
		});
		if (this.canvas.width !== width) this.canvas.width = width;
		if (this.canvas.height !== height) this.canvas.height = height;
	}

	private upload(view: FrameView): void {
		if (!this.source) throw new Error("source texture is not allocated");
		// No 256-byte row alignment: writeTexture accepts any bytesPerRow.
		this.device.queue.writeTexture(
			{ texture: this.source },
			view.data,
			{ bytesPerRow: view.stride, rowsPerImage: view.height },
			{ width: view.width, height: view.height },
		);
	}

	private encode(encoder: GPUCommandEncoder, target: GPUTextureView, pipeline: GPURenderPipeline = this.pipeline): void {
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{
					view: target,
					clearValue: { r: 0, g: 0, b: 0, a: 1 },
					loadOp: "clear",
					storeOp: "store",
				},
			],
		});
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, this.bindGroup);
		pass.draw(3);
		pass.end();
	}

	/** Upload one frame and draw it to the page canvas. Synchronous by design. */
	present(view: FrameView): void {
		if (this.destroyed) throw new Error("presenter is destroyed");
		if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
		this.resize(view.width, view.height);

		const uploadStart = performance.now();
		if (this.damage.differs(view)) {
			this.upload(view);
			this.damage.commit(view);
			this.stats.uploads++;
		} else {
			// The source texture already holds these exact bytes; only draw.
			this.stats.skippedUploads++;
		}
		const drawStart = performance.now();
		let texture: GPUTexture;
		try {
			texture = this.context.getCurrentTexture();
		} catch (error) {
			this.stats.dropped++;
			throw error;
		}
		const encoder = this.device.createCommandEncoder({ label: "wm-display" });
		this.encode(encoder, texture.createView());
		this.device.queue.submit([encoder.finish()]);
		const end = performance.now();

		const uploadMs = drawStart - uploadStart;
		const drawMs = end - drawStart;
		this.stats.frames++;
		this.stats.lastUploadMs = uploadMs;
		this.stats.lastDrawMs = drawMs;
		this.stats.uploadMs += uploadMs;
		this.stats.drawMs += drawMs;
		// Only claim the path after a frame really reached the swapchain.
		this.active = true;
	}

	/**
	 * Upload and draw to an offscreen target, with no swapchain and no
	 * readback. This is the shape measured in `docs/research/webgpu.md`; the
	 * benchmark uses it to show how much of the page-canvas cost is the
	 * headless SwiftShader swapchain rather than the upload.
	 */
	renderOffscreen(view: FrameView): { uploadMs: number; drawMs: number } {
		if (this.destroyed) throw new Error("presenter is destroyed");
		if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
		this.resize(view.width, view.height);
		if (!this.offscreenTarget) {
			this.offscreenTarget = this.device.createTexture({
				label: "wm-display-offscreen",
				size: { width: view.width, height: view.height },
				format: "rgba8unorm",
				usage: GPUTextureUsage.RENDER_ATTACHMENT,
			});
		}
		const uploadStart = performance.now();
		this.upload(view);
		const drawStart = performance.now();
		const encoder = this.device.createCommandEncoder({ label: "wm-display-offscreen" });
		this.encode(encoder, this.offscreenTarget.createView(), this.verifyPipeline);
		this.device.queue.submit([encoder.finish()]);
		return { uploadMs: drawStart - uploadStart, drawMs: performance.now() - drawStart };
	}

	/**
	 * Render the same view into an offscreen `rgba8unorm` texture and read it
	 * back. This is the verification path: it does not depend on the headless
	 * compositor and returns tightly packed RGBA bytes.
	 */
	async verify(view: FrameView): Promise<{ width: number; height: number; data: Uint8Array }> {
		if (this.destroyed) throw new Error("presenter is destroyed");
		this.resize(view.width, view.height);
		this.upload(view);

		const width = view.width;
		const height = view.height;
		const target = this.device.createTexture({
			label: "wm-display-verify",
			size: { width, height },
			format: "rgba8unorm",
			usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
		});
		const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
		const buffer = this.device.createBuffer({
			label: "wm-display-verify",
			size: bytesPerRow * height,
			usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
		});
		try {
			const encoder = this.device.createCommandEncoder({ label: "wm-display-verify" });
			this.encode(encoder, target.createView(), this.verifyPipeline);
			encoder.copyTextureToBuffer(
				{ texture: target },
				{ buffer, bytesPerRow, rowsPerImage: height },
				{ width, height },
			);
			this.device.queue.submit([encoder.finish()]);
			await buffer.mapAsync(GPUMapMode.READ);
			const mapped = new Uint8Array(buffer.getMappedRange());
			const data = new Uint8Array(width * height * 4);
			if (bytesPerRow === width * 4) {
				data.set(mapped);
			} else {
				for (let row = 0; row < height; row++) {
					data.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + width * 4), row * width * 4);
				}
			}
			buffer.unmap();
			return { width, height, data };
		} finally {
			buffer.destroy();
			target.destroy();
		}
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.damage.reset();
		this.source?.destroy();
		this.source = undefined;
		this.offscreenTarget?.destroy();
		this.offscreenTarget = undefined;
		try {
			this.context?.unconfigure();
		} catch {
			// Already unconfigured or lost.
		}
		this.device.destroy();
	}
}

function reportAdapter(adapter: GPUAdapter): WebGpuAdapterReport {
	const maybe = adapter as unknown as {
		info?: AdapterInfoLike;
		isFallbackAdapter?: boolean;
	};
	const info = maybe.info ?? {};
	return {
		...(info.vendor ? { vendor: info.vendor } : {}),
		...(info.architecture ? { architecture: info.architecture } : {}),
		...(info.device ? { device: info.device } : {}),
		...(info.description ? { description: info.description } : {}),
		fallback: maybe.isFallbackAdapter ?? false,
	};
}
