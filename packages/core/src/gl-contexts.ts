/**
 * Track every WebGL2 context Unkernel's GL loader creates for one machine.
 *
 * Unkernel's `GpuRenderer` does not expose a way to enumerate its contexts and
 * its loader drops references without calling `WEBGL_lose_context`. A machine
 * that never called `machine.gpu.scanout`, or stopped after a renderer renewal
 * the page did not poll, would otherwise keep one of the page's few WebGL2
 * contexts alive until garbage collection.
 *
 * We pass the GL loader a tiny module wrapper (a per-machine Blob URL) that
 * wraps `Module.virgl.init(gl)` and reports the context to this tracker before
 * handing it to virglrenderer. Unkernel calls the same module URL again for
 * every renewal, so every context ever created for the machine is recorded
 * independently of what the page observed.
 */

const REGISTRY_NAME = "wirtualize.webmachine.gl-contexts";

type ContextCallback = (gl: WebGL2RenderingContext) => void;

function registry(): Map<string, ContextCallback> {
	const holder = globalThis as unknown as Record<PropertyKey, unknown>;
	const key = Symbol.for(REGISTRY_NAME);
	let map = holder[key] as Map<string, ContextCallback> | undefined;
	if (!map) {
		map = new Map();
		holder[key] = map;
	}
	return map;
}

/** Release one context, tolerating an already-lost context or no extension. */
export function loseContext(gl: WebGL2RenderingContext): void {
	try {
		if (!gl.isContextLost()) gl.getExtension("WEBGL_lose_context")?.loseContext();
	} catch {
		// A context from a torn-down canvas can fail these calls.
	}
}

/** The ES module source that wraps virglrenderer's default export. */
export function glModuleWrapperSource(originalModule: string, token: string): string {
	return `let original;
export default async function (opts) {
  original ??= (await import(${JSON.stringify(originalModule)})).default;
  const Module = await original(opts);
  const virgl = Module?.virgl;
  if (virgl && typeof virgl.init === "function") {
    const init = virgl.init;
    virgl.init = function (gl) {
      try {
        globalThis[Symbol.for(${JSON.stringify(REGISTRY_NAME)})]?.get?.(${JSON.stringify(token)})?.(gl);
      } catch {}
      return init.call(this, gl);
    };
  }
  return Module;
}
`;
}

export interface GlContextTracker {
	/** The wrapper module URL to pass as `gl.module`. */
	readonly moduleUrl: string;
	/** Release has run: any later renewal's context is lost immediately. */
	readonly released: boolean;
	/** Record a context (called by the module wrapper). */
	track(gl: WebGL2RenderingContext): void;
	/** Give every context back to the browser; idempotent and terminal. */
	release(): void;
}

let nextToken = 0;

export interface CreateGlContextTrackerOptions {
	/** Tests use a data URL instead of a Blob URL; default is a Blob URL. */
	makeUrl?: (source: string) => string;
}

/**
 * Create a per-machine context tracker and its module wrapper URL. Undefined
 * where Blob URLs or WebGL2 do not exist.
 */
export function createGlContextTracker(
	originalModule: string | URL,
	options: CreateGlContextTrackerOptions = {},
): GlContextTracker | undefined {
	const makeUrl =
		options.makeUrl ??
		(typeof Blob === "function" && typeof URL?.createObjectURL === "function"
			? (source: string) => URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
			: undefined);
	if (!makeUrl) return undefined;
	const token = `wm-gl-${(nextToken++).toString(36)}-${Date.now().toString(36)}`;
	const original = typeof originalModule === "string" ? originalModule : originalModule.href;
	const moduleUrl = makeUrl(glModuleWrapperSource(original, token));
	const contexts = new Set<WebGL2RenderingContext>();
	let released = false;

	const tracker: GlContextTracker = {
		moduleUrl,
		get released() {
			return released;
		},
		track(gl) {
			if (released) {
				loseContext(gl);
				return;
			}
			contexts.add(gl);
		},
		release() {
			if (released) return;
			released = true;
			for (const gl of contexts) loseContext(gl);
			contexts.clear();
			if (moduleUrl.startsWith("blob:") && typeof URL?.revokeObjectURL === "function") {
				URL.revokeObjectURL(moduleUrl);
			}
			// Keep the registry entry until the end of the page: a renewal that
			// was already loading when release ran can still invoke the wrapper,
			// and track() must lose its fresh context rather than leak it.
		},
	};
	registry().set(token, (gl) => tracker.track(gl));
	return tracker;
}
