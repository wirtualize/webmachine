/**
 * Presentation of a guest GL client's scanout (`?gl=1&gpu=1`).
 *
 * The guest's KMS client (kmscube, a compositor, an SDL game) renders through
 * virglrenderer into a texture of the page's WebGL2 context. On every flush
 * Unkernel blits that texture and takes it as an `ImageBitmap`; this presenter
 * draws the latest one into the display's 2D canvas. The pixels are never read
 * back to the CPU by the page. See ADR-0016 for the measured alternatives.
 *
 * It shares the 2D canvas with `Canvas2dPresenter`: only one of them presents
 * at a time, and `end()` marks the handover.
 */

import type { MachineGpu } from "@wirtualize/webmachine";

/**
 * Upper bounds for the page canvas a guest's SET_SCANOUT may drive. A scanout
 * is guest-controlled, and resizing the page's canvas allocates four bytes per
 * pixel: without a bound a guest could ask for a multi-gigabyte backing store.
 * 8192 px a side and 33,554,432 pixels (8K UHD, 128 MiB RGBA) cover real KMS
 * clients while keeping the allocation bounded.
 */
export const MAX_SCANOUT_WIDTH = 8192;
export const MAX_SCANOUT_HEIGHT = 8192;
export const MAX_SCANOUT_PIXELS = 33_554_432;

/** True when the scanout's guest-reported size is safe to give the page canvas. */
export function validScanoutSize(width: number, height: number): boolean {
	return (
		Number.isSafeInteger(width) &&
		Number.isSafeInteger(height) &&
		width >= 1 &&
		height >= 1 &&
		width <= MAX_SCANOUT_WIDTH &&
		height <= MAX_SCANOUT_HEIGHT &&
		width * height <= MAX_SCANOUT_PIXELS
	);
}

export interface ScanoutPresenterStats {
	/** Guest frames drawn into the canvas. */
	frames: number;
	/** Animation frames with nothing new from the guest; the canvas was left alone. */
	unchanged: number;
	/** Guest frames that were replaced by a newer one before the page could draw them. */
	dropped: number;
	/** CPU time in `drawImage`, last frame and total. */
	lastDrawMs: number;
	drawMs: number;
}

export class ScanoutPresenter {
	readonly stats: ScanoutPresenterStats = { frames: 0, unchanged: 0, dropped: 0, lastDrawMs: 0, drawMs: 0 };

	private readonly canvas: HTMLCanvasElement;
	private readonly context: CanvasRenderingContext2D;
	private live = false;
	private seq = 0;

	constructor(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) {
		this.canvas = canvas;
		this.context = context;
	}

	/** The canvas currently shows a scanout (possibly its last frame). */
	get active(): boolean {
		return this.live;
	}

	/**
	 * Draw the scanout's latest frame if the canvas does not show it yet.
	 * True when the canvas changed, false when there was nothing new, undefined
	 * when no GL client has the display.
	 */
	present(gpu: MachineGpu): boolean | undefined {
		const scanout = gpu.scanout;
		if (!scanout) return undefined;
		// Ignore an out-of-range guest size instead of resizing to it; keep the
		// last good frame on the canvas.
		if (!validScanoutSize(scanout.width, scanout.height)) return false;
		const { canvas, context } = this;
		// A resize clears the canvas, and another presenter may have drawn on it
		// since: in both cases the current frame must be drawn again.
		let force = !this.live;
		if (canvas.width !== scanout.width || canvas.height !== scanout.height) {
			canvas.width = scanout.width;
			canvas.height = scanout.height;
			force = true;
		}

		const start = performance.now();
		// An XRGB buffer's fourth byte is undefined. `copy` stores the frame's
		// colours as they are instead of blending them over the previous frame.
		context.globalCompositeOperation = "copy";
		const drawn = gpu.drawFrame(context, force);
		context.globalCompositeOperation = "source-over";
		if (!drawn) {
			// Also false before the client's first flush: then keep forcing.
			if (force) this.live = false;
			else this.stats.unchanged++;
			return false;
		}
		this.live = true;
		this.stats.lastDrawMs = performance.now() - start;
		this.stats.drawMs += this.stats.lastDrawMs;
		this.stats.frames++;
		if (this.seq > 0 && scanout.seq > this.seq + 1) this.stats.dropped += scanout.seq - this.seq - 1;
		this.seq = scanout.seq;
		return true;
	}

	/** The scanout left the display; the next one starts with a full draw. */
	end(): void {
		this.live = false;
		this.seq = 0;
	}
}
