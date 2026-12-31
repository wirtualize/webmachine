/**
 * WebGPU presentation of the guest framebuffer.
 *
 * The guest writes XRGB8888 pixels into kernel memory. `FrameView` lends us a
 * view of those bytes; we upload it as `bgra8unorm` (no CPU swizzle), then
 * draw a full-screen triangle that samples the texture and forces alpha to 1
 * (the guest's X byte is not alpha). That is the whole per-frame cost.
 *
 * Uploads are damage-driven: `FrameDamageTracker` compares the view with the
 * frame last written to the texture and returns either "nothing changed" (draw
 * only), a bounding rectangle of the changed pixels (one sub-rectangle
 * `writeTexture` with `origin`), or "full frame" (first frame, resize, a change
 * too large for a sub-rectangle to pay off, or a layout the API cannot express
 * as a partial write).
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
import {
	damageScanLayout,
	loadDamageScanModule,
	instantiateDamageScan,
	type DamageScanEngine,
	type WasmDamageScan,
} from "./damage-scan.ts";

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

/** A half-open pixel rectangle: `[x, x + width) x [y, y + height)`. */
export interface DamageRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** What a `FrameDamageTracker` says about one frame against the last upload. */
export type FrameDamage =
	/** Every visible byte matches the texture; draw only. */
	| { readonly kind: "none" }
	/** Upload the whole frame. */
	| {
			readonly kind: "full";
			readonly reason: "first-frame" | "resize" | "layout" | "short-view" | "large" | "forced";
	  }
	/** Upload only this bounding box of changed pixels. */
	| { readonly kind: "partial"; readonly rect: DamageRect };

/**
 * A bounding box that covers at least this fraction of the frame is uploaded
 * as the whole frame instead. One `writeTexture` call then copies exactly the
 * view bytes with no offset arithmetic, and a pair of small changes in
 * opposite corners (whose bounding box is nearly the frame) cannot turn into a
 * full-frame copy with extra row strides.
 */
const FULL_UPLOAD_RATIO = 0.5;

export interface WebGpuPresenterStats {
	/** Successful `present()` calls. */
	frames: number;
	/** Frames whose pixels reached `queue.writeTexture` (full frame or sub-rect). */
	uploads: number;
	/**
	 * Uploads that wrote a sub-rectangle rather than the whole frame. Always
	 * `uploads - partialUploads` whole-frame writes.
	 */
	partialUploads: number;
	/** Frames drawn from the previous upload because every visible byte was unchanged. */
	skippedUploads: number;
	/** Pixels written by `writeTexture` since creation (full frames + sub-rects). */
	uploadedPixels: number;
	/** Pixels drawn since creation: `width * height` per successful `present()`. */
	presentedPixels: number;
	/** Pixels in the most recent upload; 0 on a skip. */
	lastUploadPixels: number;
	/** Destination rectangle of the most recent upload; undefined on a skip. */
	lastUploadRect: DamageRect | undefined;
	/** CPU time in `queue.writeTexture`, last frame and since creation. */
	lastUploadMs: number;
	uploadMs: number;
	/**
	 * CPU time scanning for damage (part of `uploadMs`), last frame and since
	 * creation. 0 when the caller forced a full upload and no scan ran.
	 */
	lastDamageMs: number;
	damageMs: number;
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
 * Remembers the last frame uploaded to the GPU and computes the bounding
 * rectangle of the pixels that changed since.
 *
 * `FrameView.data` aliases guest memory and is overwritten in place, so the
 * previous frame must be copied. Only visible pixels are compared: a row's
 * bytes past `width * 4` are padding that `writeTexture` never reads, and the
 * last row may be truncated to `width * 4` (`frame-view.ts`). The scan reads
 * within each row only, so it never leaves either buffer.
 *
 * The rectangle is the *bounding box* of every changed pixel, not a minimal
 * set of rectangles: a moving sprite yields one box that covers both its old
 * and new position (both really changed in the guest's framebuffer). Two
 * changes on opposite edges yield a nearly frame-sized box, which is why a box
 * covering `FULL_UPLOAD_RATIO` or more of the frame is reported as a full
 * upload instead.
 */
export interface FrameDamageTrackerOptions {
	/**
	 * Use the WebAssembly SIMD scan when the engine supports it. Default true;
	 * false forces the JavaScript scan (tests compare both paths).
	 */
	wasm?: boolean;
}

export class FrameDamageTracker {
	private width = 0;
	private height = 0;
	private stride = 0;
	/** Length in bytes of the committed baseline; 0 when there is none. */
	private baselineLength = 0;
	/**
	 * JavaScript baseline copy. Only used when the wasm scan is unavailable
	 * (or explicitly disabled); otherwise the baseline lives in `wasm.memory`.
	 */
	private pixels: Uint8Array | undefined;
	private readonly wasmRequested: boolean;
	private wasmUnavailable = false;
	private wasm: WasmDamageScan | undefined;
	private slotBytes = 0;
	private resultOffset = 0;
	private baseSlot = 0;
	/** View copied into the staging slot by the last `inspect()`, if any. */
	private stagedView: FrameView | undefined;
	private stagedData: Uint8Array | undefined;
	private lastEngine: DamageScanEngine | undefined;

	constructor(options: FrameDamageTrackerOptions = {}) {
		this.wasmRequested = options.wasm ?? true;
	}

	/** Engine that performed the most recent damage scan, if any frame has been scanned. */
	get engine(): DamageScanEngine | undefined {
		return this.lastEngine;
	}

	/**
	 * Make the wasm memory large enough for two frame slots plus the result
	 * block, allocating it on first use. Returns undefined when wasm is
	 * disabled or cannot be allocated; any committed baseline is migrated to
	 * the JavaScript copy so the fallback keeps working.
	 */
	private prepareWasm(expected: number): WasmDamageScan | undefined {
		if (!this.wasmRequested || this.wasmUnavailable) return undefined;
		const module = loadDamageScanModule();
		if (!module) {
			this.disableWasm();
			return undefined;
		}
		const layout = damageScanLayout(expected);
		if (!layout) {
			this.disableWasm();
			return undefined;
		}
		const { slotBytes, resultOffset, pages } = layout;
		try {
			if (!this.wasm) {
				this.wasm = instantiateDamageScan(module, pages);
				this.baseSlot = 0;
			} else {
				const have = this.wasm.memory.buffer.byteLength / 65536;
				if (have < pages) this.wasm.memory.grow(pages - have);
			}
		} catch {
			this.disableWasm();
			return undefined;
		}
		this.slotBytes = slotBytes;
		this.resultOffset = resultOffset;
		return this.wasm;
	}

	private disableWasm(): void {
		if (this.wasm && this.baselineLength > 0) {
			const layout = damageScanLayout(this.baselineLength);
			if (layout) {
				const previous = new Uint8Array(
					this.wasm.memory.buffer,
					this.baseSlot * layout.slotBytes,
					this.baselineLength,
				);
				this.pixels = previous.slice();
			}
		}
		this.wasm = undefined;
		this.wasmUnavailable = true;
		this.stagedView = undefined;
		this.stagedData = undefined;
	}

	/**
	 * Classify `view` against the snapshot taken by the last `commit()`.
	 * Pure: it does not change the baseline, so the caller can decide whether
	 * the upload succeeded before committing.
	 */
	inspect(view: FrameView): FrameDamage {
		// A staging copy is only valid for the view that staged it.
		this.stagedView = undefined;
		this.stagedData = undefined;
		if (view.width !== this.width || view.height !== this.height || view.stride !== this.stride) {
			return { kind: "full", reason: this.baselineLength ? "resize" : "first-frame" };
		}
		if (!this.baselineLength) return { kind: "full", reason: "first-frame" };
		// Rows are `stride` bytes except possibly the last, which may stop at
		// the last pixel. A baseline of another length cannot be compared.
		const expected = viewByteLength(view.width, view.height, view.stride);
		if (this.baselineLength !== expected) return { kind: "full", reason: "layout" };
		if (view.data.byteLength < expected) return { kind: "full", reason: "short-view" };

		const width = view.width;
		const height = view.height;
		const stride = view.stride;
		const rowBytes = width * 4;
		const totalPixels = width * height;
		/** Pixels a bounding box may cover before a full frame upload wins. */
		const largeArea = totalPixels * FULL_UPLOAD_RATIO;

		const currentAligned = (stride & 3) === 0 && (view.data.byteOffset & 3) === 0;
		if (currentAligned) {
			const wasm = this.prepareWasm(expected);
			if (wasm) {
				const baseOffset = this.baseSlot * this.slotBytes;
				const currentOffset = (1 - this.baseSlot) * this.slotBytes;
				let copied = false;
				try {
					const memory = new Uint8Array(wasm.memory.buffer);
					memory.set(view.data.subarray(0, expected), currentOffset);
					copied = true;
				} catch {
					// Allocation or copy failed: migrate the baseline and let
					// the JavaScript scan below handle this frame.
					this.disableWasm();
				}
				if (copied) {
					this.stagedView = view;
					this.stagedData = view.data;
					this.lastEngine = "wasm";
					try {
						// `largeArea` can be fractional (odd pixel count); the wasm
						// module takes an integer and checks `>=`, so round it up.
						const code = wasm.scan(
							baseOffset,
							currentOffset,
							stride,
							width,
							height,
							Math.ceil(largeArea),
							this.resultOffset,
						);
						if (code !== 0) return { kind: "full", reason: "large" };
						const bounds = new Int32Array(wasm.memory.buffer, this.resultOffset, 4);
						const minX = bounds[0]!;
						const maxX = bounds[1]!;
						const minY = bounds[2]!;
						const maxY = bounds[3]!;
						if (maxY < 0) {
							// The staged copy is not needed for a skip; clear it so a
							// later commit() cannot swap in stale bytes after the view
							// is mutated in place.
							this.stagedView = undefined;
							this.stagedData = undefined;
							return { kind: "none" };
						}
						return { kind: "partial", rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY + 1 } };
					} catch {
						// A trap or bounds failure must not break presentation:
						// migrate the baseline and fall through to the JS scan.
						this.stagedView = undefined;
						this.stagedData = undefined;
						this.disableWasm();
					}
				}
			}
		}

		const baseline = this.wasm
			? new Uint8Array(this.wasm.memory.buffer, this.baseSlot * this.slotBytes, expected)
			: this.pixels;
		if (!baseline) return { kind: "full", reason: "first-frame" };
		this.lastEngine = "js";

		// 32-bit compares are the fast path; both byte offsets must be aligned
		// and the stride must be whole pixels for rows to line up.
		const wordAligned = currentAligned && (baseline.byteOffset & 3) === 0;
		if (wordAligned) {
			const wordsPerRow = stride >>> 2;
			const pixelsPerRow = rowBytes >>> 2;
			const current = new Uint32Array(view.data.buffer, view.data.byteOffset, expected >>> 2);
			const previous = new Uint32Array(baseline.buffer, baseline.byteOffset, expected >>> 2);
			let minX = width;
			let maxX = -1;
			let minY = height;
			let maxY = -1;
			for (let y = 0; y < height; y++) {
				const row = y * wordsPerRow;
				const end = row + pixelsPerRow;
				// Single pass per row: XOR-fold the row and remember the first
				// and last differing word only when the fold is non-zero.
				let folded = 0;
				let index = row;
				for (; index + 8 <= end; index += 8) {
					folded |=
						(current[index]! ^ previous[index]!) |
						(current[index + 1]! ^ previous[index + 1]!) |
						(current[index + 2]! ^ previous[index + 2]!) |
						(current[index + 3]! ^ previous[index + 3]!) |
						(current[index + 4]! ^ previous[index + 4]!) |
						(current[index + 5]! ^ previous[index + 5]!) |
						(current[index + 6]! ^ previous[index + 6]!) |
						(current[index + 7]! ^ previous[index + 7]!);
				}
				for (; index < end; index++) folded |= current[index]! ^ previous[index]!;
				if (folded === 0) continue;

				let first = row;
				while (first < end && current[first] === previous[first]) first++;
				let last = end - 1;
				while (last > first && current[last] === previous[last]) last--;
				const left = first - row;
				const right = last - row + 1;
				if (left < minX) minX = left;
				if (right > maxX) maxX = right;
				if (y < minY) minY = y;
				maxY = y;
				if ((maxY - minY + 1) * (maxX - minX) >= largeArea) {
					return { kind: "full", reason: "large" };
				}
			}
			if (maxY < 0) return { kind: "none" };
			if ((stride & 3) !== 0 || (view.data.byteOffset & 3) !== 0) {
				return { kind: "full", reason: "layout" };
			}
			return { kind: "partial", rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY + 1 } };
		}

		const current = view.data;
		let minX = width;
		let maxX = -1;
		let minY = height;
		let maxY = -1;
		for (let y = 0; y < height; y++) {
			const row = y * stride;
			const end = row + rowBytes;
			let folded = 0;
			for (let index = row; index < end; index++) folded |= current[index]! ^ baseline[index]!;
			if (folded === 0) continue;

			let first = row;
			while (first < end && current[first] === baseline[first]) first++;
			let last = end - 1;
			while (last > first && current[last] === baseline[last]) last--;
			// Byte offsets within the row; whole pixels for the rectangle.
			const left = (first - row) >>> 2;
			const right = ((last - row) >>> 2) + 1;
			if (left < minX) minX = left;
			if (right > maxX) maxX = right;
			if (y < minY) minY = y;
			maxY = y;
			if ((maxY - minY + 1) * (maxX - minX) >= largeArea) {
				return { kind: "full", reason: "large" };
			}
		}

		if (maxY < 0) return { kind: "none" };
		// A partial writeTexture copies from `data.subarray(...)` with the
		// view's stride, so the row start and the view base must stay on a
		// 4-byte (bgra8unorm texel) boundary.
		if ((stride & 3) !== 0 || (view.data.byteOffset & 3) !== 0) {
			return { kind: "full", reason: "layout" };
		}
		return { kind: "partial", rect: { x: minX, y: minY, width: maxX - minX, height: maxY - minY + 1 } };
	}

	/** True when `view` has not been uploaded yet or any visible byte changed. */
	differs(view: FrameView): boolean {
		const damage = this.inspect(view);
		// `differs()` never uploads or commits, so do not leave a staged copy.
		this.stagedView = undefined;
		this.stagedData = undefined;
		return damage.kind !== "none";
	}

	/** Snapshot `view` as the new baseline after a successful upload. */
	commit(view: FrameView): void {
		const length = viewByteLength(view.width, view.height, view.stride);
		const wasm = this.prepareWasm(length);
		if (wasm) {
			const staged =
				this.stagedView === view &&
				this.stagedData === view.data &&
				this.baselineLength === length &&
				this.width === view.width &&
				this.height === view.height &&
				this.stride === view.stride;
			let committed = false;
			if (staged) {
				// `inspect()` already copied this exact view into the other slot.
				this.baseSlot = 1 - this.baseSlot;
				committed = true;
			} else {
				try {
					const memory = new Uint8Array(wasm.memory.buffer);
					memory.set(
						view.data.subarray(0, Math.min(view.data.byteLength, length)),
						this.baseSlot * this.slotBytes,
					);
					committed = true;
				} catch {
					// Allocation or copy failed: keep the baseline in the JS
					// copy and fall through to the JavaScript commit below.
					this.disableWasm();
				}
			}
			if (committed) {
				this.stagedView = undefined;
				this.stagedData = undefined;
				this.pixels = undefined;
				this.width = view.width;
				this.height = view.height;
				this.stride = view.stride;
				this.baselineLength = length;
				return;
			}
		}
		this.stagedView = undefined;
		this.stagedData = undefined;
		let copy = this.pixels;
		if (!copy || copy.byteLength !== length) copy = new Uint8Array(length);
		// Copy exactly the presentable bytes; a longer view may carry a stale
		// tail and a truncated last row has only width * 4 bytes.
		copy.set(view.data.subarray(0, Math.min(view.data.byteLength, length)));
		this.pixels = copy;
		this.width = view.width;
		this.height = view.height;
		this.stride = view.stride;
		this.baselineLength = length;
	}

	/** Drop the baseline; the next frame always uploads. */
	reset(): void {
		this.baselineLength = 0;
		this.width = 0;
		this.height = 0;
		this.stride = 0;
		this.pixels = undefined;
		this.stagedView = undefined;
		this.stagedData = undefined;
	}
}

/** Bytes a `FrameView` covers: full rows except a possibly truncated last one. */
function viewByteLength(width: number, height: number, stride: number): number {
	return stride * (height - 1) + width * 4;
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
		partialUploads: 0,
		skippedUploads: 0,
		uploadedPixels: 0,
		presentedPixels: 0,
		lastUploadPixels: 0,
		lastUploadRect: undefined,
		lastUploadMs: 0,
		uploadMs: 0,
		lastDamageMs: 0,
		damageMs: 0,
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

	/** Drop the damage baseline; the next frame always uploads the whole frame. */
	resetDamage(): void {
		this.damage.reset();
	}

	/** Engine that performed the most recent damage scan, if any. */
	get damageScan(): DamageScanEngine | undefined {
		return this.damage.engine;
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
			// COPY_SRC is diagnostic: `readSource()` proves that partial
			// uploads compose into exactly the frame that was presented.
			usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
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

	/**
	 * Copy one frame, or one sub-rectangle of it, into the source texture.
	 *
	 * The full-frame case uploads `view.data` unchanged with the view's own
	 * stride. The partial case starts the data at the rectangle's first pixel
	 * (`y * stride + x * 4`) and keeps `bytesPerRow: stride`, so row `n` of
	 * the write is row `y + n` of the view, of which the API takes the first
	 * `width * 4` bytes; `size` is the rectangle and `origin` places it.
	 * `writeTexture` accepts an unaligned `bytesPerRow` and any texel-aligned
	 * origin, so no row/height padding is needed.
	 */
	private upload(view: FrameView, rect?: DamageRect): DamageRect {
		if (!this.source) throw new Error("source texture is not allocated");
		const area = rect ?? { x: 0, y: 0, width: view.width, height: view.height };
		if (area.x === 0 && area.y === 0 && area.width === view.width && area.height === view.height) {
			this.device.queue.writeTexture(
				{ texture: this.source },
				view.data,
				{ bytesPerRow: view.stride, rowsPerImage: view.height },
				{ width: view.width, height: view.height },
			);
			return area;
		}
		const offset = area.y * view.stride + area.x * 4;
		this.device.queue.writeTexture(
			{ texture: this.source, origin: { x: area.x, y: area.y } },
			view.data.subarray(offset),
			{ bytesPerRow: view.stride, rowsPerImage: area.height },
			{ width: area.width, height: area.height },
		);
		return area;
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

	/**
	 * Upload one frame (or its damage rectangle) and draw it to the page
	 * canvas. Synchronous by design.
	 *
	 * `options.full` forces a whole-frame upload and skips the damage scan; a
	 * benchmark uses it as the no-damage-tracking baseline.
	 */
	present(view: FrameView, options: { full?: boolean } = {}): void {
		if (this.destroyed) throw new Error("presenter is destroyed");
		if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
		this.resize(view.width, view.height);

		const uploadStart = performance.now();
		let damage: FrameDamage;
		let damageMs = 0;
		if (options.full) {
			// The caller wants the no-tracking baseline: no scan at all.
			damage = { kind: "full", reason: "forced" };
		} else {
			const scanStart = performance.now();
			damage = this.damage.inspect(view);
			damageMs = performance.now() - scanStart;
		}
		if (damage.kind === "none") {
			// The source texture already holds these exact bytes; only draw.
			this.stats.skippedUploads++;
			this.stats.lastUploadPixels = 0;
			this.stats.lastUploadRect = undefined;
		} else {
			const written = this.upload(view, damage.kind === "partial" ? damage.rect : undefined);
			this.damage.commit(view);
			this.stats.uploads++;
			if (damage.kind === "partial") this.stats.partialUploads++;
			this.stats.uploadedPixels += written.width * written.height;
			this.stats.lastUploadPixels = written.width * written.height;
			this.stats.lastUploadRect = { ...written };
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

		// `uploadMs` covers the damage scan plus `writeTexture`; `damageMs` is
		// the scan alone, so a caller can price the tracking itself.
		const uploadMs = drawStart - uploadStart;
		const drawMs = end - drawStart;
		this.stats.frames++;
		this.stats.presentedPixels += view.width * view.height;
		this.stats.lastUploadMs = uploadMs;
		this.stats.lastDamageMs = damageMs;
		this.stats.lastDrawMs = drawMs;
		this.stats.uploadMs += uploadMs;
		this.stats.damageMs += damageMs;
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
		// This overwrites the same source texture that `present()` tracks, so
		// the damage baseline must describe what the texture now holds.
		this.damage.commit(view);
		const drawStart = performance.now();
		const encoder = this.device.createCommandEncoder({ label: "wm-display-offscreen" });
		this.encode(encoder, this.offscreenTarget.createView(), this.verifyPipeline);
		this.device.queue.submit([encoder.finish()]);
		return { uploadMs: drawStart - uploadStart, drawMs: performance.now() - drawStart };
	}

	/**
	 * Read the source texture itself back to CPU memory, tightly packed
	 * `bgra8unorm` (`width * 4` bytes per row). Diagnostic only: the damage
	 * tests use it to prove that a sequence of partial `writeTexture` calls
	 * left the texture byte-identical to the last presented frame, which an
	 * offscreen re-upload in `verify()` could otherwise mask.
	 */
	async readSource(): Promise<{ width: number; height: number; data: Uint8Array }> {
		if (this.destroyed) throw new Error("presenter is destroyed");
		if (!this.source) throw new Error("source texture is not allocated");
		const width = this.sourceWidth;
		const height = this.sourceHeight;
		const rowBytes = width * 4;
		const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
		const buffer = this.device.createBuffer({
			label: "wm-display-read-source",
			size: bytesPerRow * height,
			usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
		});
		try {
			const encoder = this.device.createCommandEncoder({ label: "wm-display-read-source" });
			encoder.copyTextureToBuffer(
				{ texture: this.source },
				{ buffer, bytesPerRow, rowsPerImage: height },
				{ width, height },
			);
			this.device.queue.submit([encoder.finish()]);
			await buffer.mapAsync(GPUMapMode.READ);
			const mapped = new Uint8Array(buffer.getMappedRange());
			const data = new Uint8Array(rowBytes * height);
			for (let row = 0; row < height; row++) {
				data.set(mapped.subarray(row * bytesPerRow, row * bytesPerRow + rowBytes), row * rowBytes);
			}
			buffer.unmap();
			return { width, height, data };
		} finally {
			buffer.destroy();
		}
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
		// `verify()` also uploads the whole frame into the shared source
		// texture, so a later partial `present()` must diff against these bytes.
		this.damage.commit(view);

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
