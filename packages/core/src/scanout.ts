/**
 * The virtio-gpu 3D scanout: a guest KMS client's GL frames on the page.
 *
 * With `gl` and `gpu`, a guest program that puts a GL buffer on the display
 * (kmscube, a Wayland compositor, an SDL game on KMSDRM) flushes it to
 * Unkernel's `GpuRenderer`, which blits the texture into the renderer's own
 * WebGL2 drawing buffer and takes it as an `ImageBitmap`. Nothing is read back
 * to the CPU: `drawFrame()` draws that bitmap into a 2D canvas.
 *
 * The pixels are not in this thread's memory, so `frameView()` is null while
 * such a scanout is up and `frame()` is a GPU readback (for screenshots and
 * comparisons, not for every frame).
 *
 * A dumb-buffer KMS client (no GL) is not a 3D scanout: it shows through
 * `frameView()`/`frame()` like `/dev/fb0`.
 */

import { displayHostOf } from "./frame-view.js";
import type { MachineGpu, MachineGpuStats, MachineScanout } from "./types.js";

/** The part of Unkernel's `GpuRenderer` this module relies on. */
interface GpuRendererLike {
	readonly scanout: MachineScanout | null;
	readonly stats: MachineGpuStats;
	drawFrame(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, force?: boolean): boolean | null;
	texture(resource: number): { gl: WebGL2RenderingContext } | null;
}

function rendererOf(handle: unknown): GpuRendererLike | undefined {
	const gpu = (handle as { gl?: { gpu?: Partial<GpuRendererLike> } } | undefined)?.gl?.gpu;
	return typeof gpu?.drawFrame === "function" ? (gpu as GpuRendererLike) : undefined;
}

/** One machine's 3D scanout. Lives as long as the machine. */
export class GpuScanout implements MachineGpu {
	/** WebGL2 contexts that presented; Unkernel does not release them on exit. */
	private readonly contexts = new Set<WebGL2RenderingContext>();
	/** Renewal count of the renderer whose context is already in `contexts`. */
	private known = -1;

	private constructor(
		private readonly handle: unknown,
		private readonly renderer: GpuRendererLike,
	) {}

	/** Undefined unless the machine has a virtio-gpu device with a 3D renderer. */
	static of(handle: unknown): GpuScanout | undefined {
		const renderer = rendererOf(handle);
		return renderer && new GpuScanout(handle, renderer);
	}

	get scanout(): MachineScanout | null {
		const s = this.renderer.scanout;
		if (!s) return null;
		this.observe(s);
		return { resource: s.resource, x: s.x, y: s.y, width: s.width, height: s.height, seq: s.seq };
	}

	/** Record the WebGL2 context behind a scanout, and a renewed one after a loss. */
	private observe(s: MachineScanout): void {
		const renewals = this.renderer.stats.renewals;
		if (this.known === renewals) return;
		const gl = this.renderer.texture(s.resource)?.gl;
		if (gl) {
			this.contexts.add(gl);
			this.known = renewals;
		}
	}

	get scanoutLost(): boolean {
		const stats = this.renderer.stats;
		if (stats.losses === 0 || this.renderer.scanout) return false;
		const display = displayHostOf(this.handle);
		// Worker mode has no display host here; the renderer's flag is all there is.
		if (!display) return stats.contextLost;
		// The device still shows the client's 3D buffer (a mode, but no pixels in
		// memory) while the renderer that held the texture is gone.
		return display.mode !== null && display.pixels() === null;
	}

	get stats(): MachineGpuStats {
		const s = this.renderer.stats;
		return {
			presents: s.presents,
			reads: s.reads,
			errors: s.errors,
			glErrors: s.glErrors,
			lastError: s.lastError,
			contextLost: s.contextLost,
			losses: s.losses,
			renewals: s.renewals,
		};
	}

	drawFrame(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, force = false): boolean | null {
		return this.scanout ? this.renderer.drawFrame(context, force) : null;
	}

	/**
	 * Give the renderer's WebGL2 contexts back to the browser. Unkernel only
	 * drops its references, so each stopped machine would keep one of the
	 * page's few contexts until garbage collection. Call after the machine has
	 * exited.
	 */
	release(): void {
		// A machine can stop before the page ever read `scanout` (or after a
		// renderer renewal the page did not poll): probe the current renderer
		// once more so its context is released too.
		const s = this.renderer.scanout;
		if (s) this.observe(s);
		for (const gl of this.contexts) {
			if (!gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
		}
		this.contexts.clear();
	}
}
