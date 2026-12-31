/**
 * Bounds on guest-controlled display and frame dimensions.
 *
 * A guest's KMS/virtio-gpu scanout is guest-controlled. The page canvas, the
 * backend's WebGL2 drawing buffer, a GPU readback buffer (`frame()`) and a
 * framebuffer's host backing all scale with the reported width and height.
 * 8192 pixels per side and 33,554,432 pixels total (8K UHD, at most 128 MiB
 * RGBA) cover real KMS clients while keeping every allocation bounded.
 *
 * Enforcement is layered: Unkernel's `GpuRenderer` and `VirtioGpu` are
 * guarded before they resize or allocate (`scanout.ts` / `gpu-guard.ts`),
 * worker-mode kernel scripts route their `VirtioGpu` reads through the same
 * command bound (`worker-gpu-guard.ts`), `WebMachine` ignores out-of-range
 * display modes and refuses `frame()`,
 * `frameView()` and `readFrame()`, and the web presenters check again before
 * touching the page canvas.
 */
export const MAX_SCANOUT_WIDTH = 8192;
export const MAX_SCANOUT_HEIGHT = 8192;
export const MAX_SCANOUT_PIXELS = 33_554_432;

/** True when a guest-reported width and height are safe to display or read. */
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
