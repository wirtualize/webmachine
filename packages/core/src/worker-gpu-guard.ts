/**
 * Bound guest virtio-gpu commands in worker-mode kernels.
 *
 * In worker mode Unkernel runs its `VirtioGpu` inside the kernel worker, so
 * the inline `guardVirtioGpu(handle)` wrapper has no host object to patch and
 * the worker's 2D `SET_SCANOUT` would allocate its `4 * w * h` host backing
 * before the page-side `GpuRenderer` guard ever sees a message. Unkernel
 * builds that worker from an inlined script (a Blob URL on the web, an eval
 * string on Node); the script is passed through `guardWorkerGpuSource` while
 * `createKernel` spawns the worker, which routes each command's virtqueue read
 * through the same size bound as the inline guard.
 *
 * The transformation is version-pinned to the Unkernel worker layout (the
 * package dependency is pinned in package.json); if that layout is not found
 * the worker is left unguarded only for non-kernel workers, and a kernel
 * worker layout change fails loudly instead of silently dropping the bound.
 */

import { MAX_SCANOUT_HEIGHT, MAX_SCANOUT_PIXELS, MAX_SCANOUT_WIDTH } from "./display-bounds.js";

const KERNEL_WORKER_MARKERS = ["/*unkernel-worker:web*/", "/*unkernel-worker:node*/"];
const GUARD_FN = "__wmBoundVirtioGpuCommand";

/** The self-contained guard appended to the worker script. */
function workerGpuGuardSource(): string {
	return `function ${GUARD_FN}(cmd) {
	if (!(cmd instanceof Uint8Array) || cmd.byteLength < 28) return cmd;
	const dv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength);
	const type = dv.getUint32(0, true);
	if (type === 517 || type === 518) {
		if (cmd.byteLength < 48) return cmd;
		const width = dv.getUint32(36, true);
		const height = dv.getUint32(40, true);
		const depth = dv.getUint32(44, true);
		if (width <= ${MAX_SCANOUT_WIDTH} && height <= ${MAX_SCANOUT_HEIGHT} && depth <= ${MAX_SCANOUT_HEIGHT} && width * height * depth <= ${MAX_SCANOUT_PIXELS}) return cmd;
		const bounded = cmd.slice();
		const bdv = new DataView(bounded.buffer, bounded.byteOffset, bounded.byteLength);
		bdv.setUint32(36, 0, true);
		bdv.setUint32(40, 0, true);
		bdv.setUint32(44, 0, true);
		return bounded;
	}
	let widthAt;
	let heightAt;
	if (type === 259 || type === 257) {
		if (cmd.byteLength < 40) return cmd;
		widthAt = 32;
		heightAt = 36;
	} else if (type === 516) {
		if (cmd.byteLength < 48) return cmd;
		widthAt = 40;
		heightAt = 44;
	} else {
		return cmd;
	}
	const width = dv.getUint32(widthAt, true);
	const height = dv.getUint32(heightAt, true);
	if (width <= ${MAX_SCANOUT_WIDTH} && height <= ${MAX_SCANOUT_HEIGHT} && width * height <= ${MAX_SCANOUT_PIXELS}) return cmd;
	const bounded = cmd.slice();
	const bdv = new DataView(bounded.buffer, bounded.byteOffset, bounded.byteLength);
	bdv.setUint32(widthAt, 0, true);
	bdv.setUint32(heightAt, 0, true);
	return bounded;
}`;
}

let transformCount = 0;

/** Number of kernel-worker scripts transformed by the guard (test/diagnostic seam). */
export function workerGuardTransformCount(): number {
	return transformCount;
}

/**
 * Rewrite a worker script so Unkernel's `VirtioGpu` command drain passes every
 * command through the display-size bound before processing. Kernel-worker
 * sources only; other worker scripts are returned untouched.
 */
export function guardWorkerGpuSource(source: string): string {
	if (!KERNEL_WORKER_MARKERS.some((marker) => source.includes(marker))) return source;
	if (source.includes(`function ${GUARD_FN}(`)) return source;
	const read = /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.read\(([A-Za-z_$][\w$]*)\);this\.stats\.commands\+\+;/g;
	let matches = 0;
	const rewritten = source.replace(read, (_all, command: string, queue: string, chain: string) => {
		matches++;
		return `let ${command}=${GUARD_FN}(${queue}.read(${chain}));this.stats.commands++;`;
	});
	if (matches !== 1) {
		throw new Error(
			`unkernel worker GPU guard: expected one virtio-gpu command read in the kernel worker script, found ${matches}; this Unkernel build's worker layout is not the pinned one`,
		);
	}
	transformCount++;
	return `${rewritten}\n;${workerGpuGuardSource()}\n`;
}

function transformBlobParts(parts: unknown): unknown {
	if (!Array.isArray(parts)) return parts;
	return parts.map((part) => (typeof part === "string" ? guardWorkerGpuSource(part) : part));
}

/**
 * Wrap the global `Blob` so Unkernel's `inlineWorkerUrl()` builds its worker
 * from the guarded source. Restore the previous constructor when done.
 */
export function installBlobKernelWorkerGuard(): () => void {
	const OriginalBlob = globalThis.Blob;
	if (typeof OriginalBlob !== "function") return () => {};
	class GuardedBlob extends OriginalBlob {
		constructor(parts?: unknown, options?: BlobPropertyBag) {
			super(transformBlobParts(parts) as BlobPart[], options);
		}
	}
	globalThis.Blob = GuardedBlob as typeof Blob;
	return () => {
		if (globalThis.Blob === GuardedBlob) globalThis.Blob = OriginalBlob;
	};
}

/**
 * Wrap Node's `worker_threads.Worker` so `new Worker(code, { eval: true })`
 * receives the guarded source, and refresh built-in ESM bindings so Unkernel's
 * imported `Worker` binding sees the wrapper.
 */
async function installNodeKernelWorkerGuard(): Promise<() => void> {
	const nodeImport = (specifier: string): Promise<unknown> => import(/* @vite-ignore */ specifier);
	const { createRequire, syncBuiltinESMExports } = (await nodeImport("node:module")) as typeof import("node:module");
	const require = createRequire(import.meta.url);
	const workerThreads = require("node:worker_threads") as typeof import("node:worker_threads");
	const OriginalWorker = workerThreads.Worker;
	if (typeof OriginalWorker !== "function") return () => {};
	const GuardedWorker = class extends OriginalWorker {
		constructor(script: string | URL, options?: import("node:worker_threads").WorkerOptions) {
			super(typeof script === "string" ? guardWorkerGpuSource(script) : script, options);
		}
	} as unknown as typeof OriginalWorker;
	(workerThreads as unknown as { Worker: typeof OriginalWorker }).Worker = GuardedWorker;
	syncBuiltinESMExports();
	return () => {
		if ((workerThreads as unknown as { Worker: unknown }).Worker === GuardedWorker) {
			(workerThreads as unknown as { Worker: typeof OriginalWorker }).Worker = OriginalWorker;
			syncBuiltinESMExports();
		}
	};
}

/** Install the worker-source guard for the current platform. */
export async function installKernelWorkerGuard(): Promise<() => void> {
	const isNode =
		typeof window === "undefined" &&
		typeof process !== "undefined" &&
		typeof process.versions?.node === "string";
	if (isNode) return installNodeKernelWorkerGuard();
	if (typeof Blob === "function") return installBlobKernelWorkerGuard();
	return () => {};
}

let guardQueue: Promise<void> = Promise.resolve();

/**
 * Run `createKernel` with the worker-source guard installed. Unkernel spawns
 * the kernel worker synchronously at the start of `createKernel`, so the
 * wrapper is removed as soon as that call returns its promise; serialising the
 * tiny install/call section keeps concurrent boots from restoring each other's
 * global wrapper early.
 */
export function withKernelWorkerGuard<T>(
	run: () => Promise<T>,
	install: () => Promise<() => void> = installKernelWorkerGuard,
): Promise<T> {
	const previous = guardQueue;
	let release!: () => void;
	guardQueue = new Promise<void>((resolve) => {
		release = resolve;
	});
	return previous.catch(() => undefined).then(async () => {
		let restore: (() => void) | undefined;
		try {
			restore = await install();
			let result: Promise<T>;
			try {
				result = run();
			} finally {
				restore();
			}
			return result;
		} finally {
			release();
		}
	});
}
