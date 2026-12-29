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

import { validScanoutSize } from "./display-bounds.js";
import { displayHostOf } from "./frame-view.js";
import { loseContext } from "./gl-contexts.js";
import { forbidRendererCommand, GPU_RESP_ERR_INVALID_PARAMETER } from "./gpu-guard.js";
import type { MachineGpu, MachineGpuStats, MachineScanout } from "./types.js";

interface GpuRequestLike {
	cmd: Uint8Array;
	data?: Uint8Array;
	readLen?: number;
}

interface GpuReplyLike {
	code: number;
	data?: Uint8Array;
}

/** The part of Unkernel's `GpuRenderer` this module relies on. */
interface GpuRendererLike {
	readonly scanout: MachineScanout | null;
	readonly stats: MachineGpuStats;
	call?(req: GpuRequestLike): GpuReplyLike | Promise<GpuReplyLike>;
	post?(req: GpuRequestLike): void;
	drawFrame(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, force?: boolean): boolean | null;
	texture(resource: number): { gl: WebGL2RenderingContext } | null;
}

function rendererOf(handle: unknown): GpuRendererLike | undefined {
	const gpu = (handle as { gl?: { gpu?: Partial<GpuRendererLike> } } | undefined)?.gl?.gpu;
	return typeof gpu?.drawFrame === "function" ? (gpu as GpuRendererLike) : undefined;
}

const guardedRenderers = new WeakSet<object>();

function refuseRenderer(renderer: GpuRendererLike, what: string): void {
	if (renderer.stats) {
		renderer.stats.errors++;
		renderer.stats.lastError = `${what}: exceeds the display size limit`;
	}
}

/**
 * Intercept the raw renderer entry points before GpuRenderer resizes its
 * WebGL2 canvas (`#present`) or creates a GPU resource for an out-of-range
 * guest SET_SCANOUT / RESOURCE_CREATE_3D. GpuRenderer forwards through these
 * public methods from VirtioGpu's backend link, so an invalid command can be
 * refused before it runs.
 */
function guardRenderer(renderer: GpuRendererLike): void {
	if (guardedRenderers.has(renderer)) return;
	guardedRenderers.add(renderer);
	const call = renderer.call?.bind(renderer);
	if (call) {
		renderer.call = (req) => {
			const bad = forbidRendererCommand(req.cmd);
			if (bad) {
				refuseRenderer(renderer, bad);
				return { code: GPU_RESP_ERR_INVALID_PARAMETER };
			}
			return call(req);
		};
	}
	const post = renderer.post?.bind(renderer);
	if (post) {
		renderer.post = (req) => {
			const bad = forbidRendererCommand(req.cmd);
			if (bad) {
				refuseRenderer(renderer, bad);
				return;
			}
			post(req);
		};
	}
}

/** One machine's 3D scanout. Lives as long as the machine. */
export class GpuScanout implements MachineGpu {
	/** WebGL2 contexts that presented; Unkernel does not release them on exit. */
	private readonly contexts = new Set<WebGL2RenderingContext>();
	/** Renewal count of the renderer whose context is already in `contexts`. */
	private known = -1;
	/** Terminal: contexts after this point are lost immediately, never tracked. */
	private released = false;

	private constructor(
		private readonly handle: unknown,
		private readonly renderer: GpuRendererLike,
	) {}

	/** Undefined unless the machine has a virtio-gpu device with a 3D renderer. */
	static of(handle: unknown): GpuScanout | undefined {
		const renderer = rendererOf(handle);
		if (!renderer) return undefined;
		guardRenderer(renderer);
		return new GpuScanout(handle, renderer);
	}

	/** The renderer's scanout without size validation, for SDK guards. */
	get uncheckedScanout(): MachineScanout | null {
		return this.renderer.scanout;
	}

	get scanout(): MachineScanout | null {
		const s = this.renderer.scanout;
		if (!s) return null;
		if (this.released) {
			// A pending renewal after release: do not hand it out or track it.
			const gl = this.renderer.texture(s.resource)?.gl;
			if (gl) loseContext(gl);
			return null;
		}
		if (!validScanoutSize(s.width, s.height)) return null;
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
		if (this.released) return false;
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
		if (this.released) return null;
		return this.scanout ? this.renderer.drawFrame(context, force) : null;
	}

	/**
	 * Give the renderer's WebGL2 contexts back to the browser. Unkernel only
	 * drops its references, so each stopped machine would keep one of the
	 * page's few contexts until garbage collection. The machine's
	 * `GlContextTracker` (gl-contexts.ts) covers contexts the page never
	 * observed; this method is terminal and also loses any renewal context
	 * that reaches the getter afterwards.
	 */
	release(): void {
		if (this.released) return;
		this.released = true;
		// Unkernel nulls the renderer scanout before a normal exit reaches us;
		// probe the current one when it is still set, and give back every
		// context recorded while the machine ran.
		const s = this.renderer.scanout;
		if (s) {
			const gl = this.renderer.texture(s.resource)?.gl;
			if (gl) this.contexts.add(gl);
		}
		for (const gl of this.contexts) loseContext(gl);
		this.contexts.clear();
	}
}
