/**
 * Low-copy framebuffer views.
 *
 * Unkernel's `kwfb` device keeps the guest's pixels in the kernel's wasm
 * memory and `DisplayHost.pixels()` returns a `Uint8Array` over that memory
 * without copying or swizzling. That is exactly what a GPU presenter wants:
 * upload the guest's native XRGB8888 bytes once and let the shader ignore the
 * unused X byte.
 *
 * The view is only valid until the kernel runs again. The guest may close
 * `/dev/fb0`, the kernel may reuse the memory, and a scanout source may change.
 * A consumer must therefore upload inside the same turn that obtained the view
 * and must never retain or mutate it. When no copy-free view exists (worker
 * mode, a scanout that is not in this thread's memory, an unsupported format)
 * `frameView()` returns null and callers fall back to `frame()`.
 */

import { FOURCC_XRGB8888 } from "unkernel";
import { validScanoutSize } from "./display-bounds.js";

/** Pixel layout of a frame view. Only kwfb's XRGB8888 exists today. */
export type FrameFormat = "xrgb8888";

/**
 * A borrowed view of the framebuffer the guest is drawing into.
 *
 * `data` covers `stride * height` bytes (or `stride * (height - 1) + width * 4`
 * for a scanout whose last row is not padded); each pixel is little-endian
 * B, G, R, X. Upload it as a `bgra8unorm` texture and force alpha to 1 in the
 * shader — the X byte is not alpha.
 */
export interface FrameView {
	readonly width: number;
	readonly height: number;
	/** Bytes per row, including any padding. */
	readonly stride: number;
	readonly format: FrameFormat;
	/** Live view over kernel memory. Valid only until the kernel runs again. */
	readonly data: Uint8Array;
	/**
	 * Changes on attach, detach and mode change — not on every pixel write.
	 * A presenter uses it to rebuild size-dependent resources.
	 */
	readonly modeSeq: number;
}

/** The part of Unkernel's DisplayHost this module relies on. */
interface DisplayHostLike {
	readonly mode: { width: number; height: number; stride: number; format: number } | null;
	pixels(): Uint8Array | null;
}

/**
 * The low-level kernel object reachable from a `KernelInstance`. A
 * `WorkerKernel` has no such object: its frames cross the thread boundary by
 * message, so there is no in-thread view to lend.
 */
interface KernelLike {
	readonly display?: DisplayHostLike;
}

/** Find Unkernel's display host behind a `KernelHandle`, if this thread owns it. */
export function displayHostOf(handle: unknown): DisplayHostLike | undefined {
	if (!handle || typeof handle !== "object") return undefined;
	const kernel = (handle as { kernel?: unknown }).kernel;
	if (!kernel || typeof kernel !== "object") return undefined;
	const display = (kernel as KernelLike).display;
	if (!display || typeof display.pixels !== "function") return undefined;
	return display;
}

/**
 * Wrap the current framebuffer in a `FrameView`, or return null when there is
 * nothing shown or no copy-free view is available.
 */
export function frameViewOf(handle: unknown, modeSeq: number): FrameView | null {
	const display = displayHostOf(handle);
	if (!display) return null;
	const mode = display.mode;
	if (!mode) return null;
	if (mode.format !== FOURCC_XRGB8888) return null;
	if (!validScanoutSize(mode.width, mode.height) || mode.stride < mode.width * 4) return null;

	let data: Uint8Array | null;
	try {
		data = display.pixels();
	} catch {
		return null;
	}
	if (!data) return null;
	// writeTexture's data layout: full rows except the last, which may stop at
	// the last pixel. Refuse a short buffer instead of uploading garbage.
	const minimum = mode.stride * (mode.height - 1) + mode.width * 4;
	if (data.byteLength < minimum) return null;

	return {
		width: mode.width,
		height: mode.height,
		stride: mode.stride,
		format: "xrgb8888",
		data,
		modeSeq,
	};
}
