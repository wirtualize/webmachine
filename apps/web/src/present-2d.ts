/**
 * 2D canvas presentation of the guest framebuffer with rectangle damage.
 *
 * This is the fallback path's counterpart to `WebGpuPresenter`: where WebGPU
 * uploads the guest's native XRGB8888 bytes to a texture, a 2D canvas needs
 * RGBA `ImageData`. The old fallback called `machine.frame()` every frame,
 * which swizzles the whole framebuffer on the CPU and then `putImageData`s the
 * whole canvas.
 *
 * This presenter uses the copy-free `FrameView` instead:
 *
 *   FrameDamageTracker.inspect(view)
 *     none    -> nothing; the canvas already shows these pixels
 *     partial -> swizzle just the changed rectangle, putImageData(x, y)
 *     full    -> swizzle the whole frame, putImageData(0, 0)
 *
 * Only the damage rectangle is converted to RGBA and only that rectangle is
 * written to the canvas. `frameView()` is borrowed, so the work happens in the
 * same synchronous turn.
 *
 * The presenter is presentation only; it does not change the SDK or the guest.
 */

import type { FrameView } from "@wirtualize/webmachine";
import type { DamageScanEngine } from "./damage-scan.ts";
import { FrameDamageTracker, type DamageRect, type FrameDamage } from "./present-webgpu";

export interface Canvas2dPresenterStats {
	/** Successful `present()` calls. */
	frames: number;
	/** Frames whose pixels reached `putImageData` (full frame or sub-rect). */
	uploads: number;
	/** Uploads that wrote a sub-rectangle rather than the whole frame. */
	partialUploads: number;
	/** Frames drawn from the previous upload because every visible byte was unchanged. */
	skippedUploads: number;
	/** Pixels converted and written to the canvas since creation. */
	uploadedPixels: number;
	/** Pixels presented since creation: `width * height` per successful `present()`. */
	presentedPixels: number;
	/** Pixels in the most recent upload; 0 on a skip. */
	lastUploadPixels: number;
	/** Destination rectangle of the most recent upload; undefined on a skip. */
	lastUploadRect: DamageRect | undefined;
	/** CPU time in the damage scan plus swizzle/putImageData, last frame and total. */
	lastUploadMs: number;
	uploadMs: number;
	/** CPU time scanning for damage (part of `uploadMs`), last frame and total. */
	lastDamageMs: number;
	damageMs: number;
	/** CPU time in swizzle + `putImageData` (part of `uploadMs`), last frame and total. */
	lastDrawMs: number;
	drawMs: number;
}

export interface Canvas2dPresenterOptions {
	/**
	 * Reuse one full-frame RGBA scratch buffer instead of allocating one per
	 * upload. On by default; the benchmark's "alloc" baseline turns it off to
	 * reproduce the old `machine.frame()` cost.
	 */
	reuseScratch?: boolean;
}

/**
 * One 2D canvas with damage-driven `putImageData`.
 *
 * Not thread-safe and not meant to be shared: create one presenter per canvas.
 * `present()` must run in the same turn as `frameView()`.
 */
export class Canvas2dPresenter {
	readonly stats: Canvas2dPresenterStats = {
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
	};

	private readonly canvas: HTMLCanvasElement;
	private readonly context: CanvasRenderingContext2D;
	private readonly damage = new FrameDamageTracker();
	private readonly reuseScratch: boolean;
	/** RGBA bytes for the rectangle being written; grown on demand. */
	private scratch = new Uint8ClampedArray(0);
	private width = 0;
	private height = 0;
	private destroyed = false;

	constructor(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, options: Canvas2dPresenterOptions = {}) {
		this.canvas = canvas;
		this.context = context;
		this.reuseScratch = options.reuseScratch ?? true;
	}

	/** Engine that performed the most recent damage scan, if any. */
	get damageScan(): DamageScanEngine | undefined {
		return this.damage.engine;
	}

	/** Match the canvas backing store to the guest mode. */
	resize(width: number, height: number): void {
		if (width <= 0 || height <= 0) throw new RangeError(`invalid display size ${width}x${height}`);
		if (width === this.width && height === this.height) return;
		if (this.canvas.width !== width) this.canvas.width = width;
		if (this.canvas.height !== height) this.canvas.height = height;
		this.width = width;
		this.height = height;
		// Resizing clears the canvas; the next frame must write every pixel.
		this.damage.reset();
	}

	/**
	 * Convert `view` (XRGB8888) to RGBA and write it to the canvas.
	 *
	 * `options.full` forces a whole-frame write and skips the damage scan; it is
	 * the no-tracking baseline for benchmarks. Returns the rectangle written, or
	 * undefined when the canvas already held these pixels.
	 */
	present(view: FrameView, options: { full?: boolean } = {}): DamageRect | undefined {
		if (this.destroyed) throw new Error("presenter is destroyed");
		const minimum = view.stride * (view.height - 1) + view.width * 4;
		if (view.data.byteLength < minimum) {
			throw new RangeError("frame view is shorter than its declared size");
		}
		this.resize(view.width, view.height);

		const uploadStart = performance.now();
		let damage: FrameDamage;
		let damageMs = 0;
		if (options.full) {
			damage = { kind: "full", reason: "forced" };
		} else {
			const scanStart = performance.now();
			damage = this.damage.inspect(view);
			damageMs = performance.now() - scanStart;
		}

		let written: DamageRect | undefined;
		if (damage.kind === "none") {
			this.stats.skippedUploads++;
			this.stats.lastUploadPixels = 0;
			this.stats.lastUploadRect = undefined;
		} else {
			const rect =
				damage.kind === "partial"
					? damage.rect
					: { x: 0, y: 0, width: view.width, height: view.height };
			const image = this.swizzle(view, rect);
			const drawStart = performance.now();
			this.context.putImageData(image, rect.x, rect.y);
			const drawMs = performance.now() - drawStart;
			this.damage.commit(view);
			written = rect;
			this.stats.uploads++;
			if (damage.kind === "partial") this.stats.partialUploads++;
			this.stats.uploadedPixels += rect.width * rect.height;
			this.stats.lastUploadPixels = rect.width * rect.height;
			this.stats.lastUploadRect = { ...rect };
			this.stats.lastDrawMs = drawMs;
			this.stats.drawMs += drawMs;
		}

		const uploadMs = performance.now() - uploadStart;
		this.stats.frames++;
		this.stats.presentedPixels += view.width * view.height;
		this.stats.lastUploadMs = uploadMs;
		this.stats.lastDamageMs = damageMs;
		this.stats.uploadMs += uploadMs;
		this.stats.damageMs += damageMs;
		return written;
	}

	/** Drop the damage baseline and forget the size; the next frame writes every pixel. */
	reset(): void {
		this.damage.reset();
		// The canvas element may have been resized by another presenter (the
		// benchmark drives synthetic frames through a temporary one); forcing
		// the next `resize()` to run makes the backing store match the guest
		// again without clearing it here.
		this.width = 0;
		this.height = 0;
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.damage.reset();
		this.scratch = new Uint8ClampedArray(0);
	}

	/**
	 * Build an `ImageData` for `rect` from the view's little-endian B, G, R, X
	 * bytes. The guest's X byte is not alpha, so every output pixel gets 255.
	 */
	private swizzle(view: FrameView, rect: DamageRect): ImageData {
		const pixels = rect.width * rect.height;
		const bytes = pixels * 4;
		if (!this.reuseScratch || this.scratch.length < bytes) this.scratch = new Uint8ClampedArray(bytes);
		const out = this.reuseScratch ? this.scratch.subarray(0, bytes) : this.scratch;
		const source = view.data;
		const stride = view.stride;
		const rowBytes = rect.width * 4;
		// The 32-bit path matches `machine.frame()`'s XRGB→RGBA word swizzle and
		// is what makes a whole-frame fallback as cheap as the old path.
		const wordAligned =
			(stride & 3) === 0 && (source.byteOffset & 3) === 0 && (out.byteOffset & 3) === 0;
		if (wordAligned) {
			const sourceWords = new Uint32Array(source.buffer, source.byteOffset, source.byteLength >>> 2);
			const outWords = new Uint32Array(out.buffer, out.byteOffset, pixels);
			const wordsPerRow = stride >>> 2;
			for (let row = 0; row < rect.height; row++) {
				let from = (rect.y + row) * wordsPerRow + rect.x;
				let to = row * rect.width;
				for (let column = 0; column < rect.width; column++) {
					const pixel = sourceWords[from++]!;
					outWords[to++] =
						0xff000000 | ((pixel & 0xff) << 16) | (pixel & 0xff00) | ((pixel >>> 16) & 0xff);
				}
			}
		} else {
			for (let row = 0; row < rect.height; row++) {
				let from = (rect.y + row) * stride + rect.x * 4;
				let to = row * rowBytes;
				for (let column = 0; column < rect.width; column++) {
					out[to] = source[from + 2]!;
					out[to + 1] = source[from + 1]!;
					out[to + 2] = source[from]!;
					out[to + 3] = 255;
					from += 4;
					to += 4;
				}
			}
		}
		return new ImageData(out as Uint8ClampedArray<ArrayBuffer>, rect.width, rect.height);
	}
}
