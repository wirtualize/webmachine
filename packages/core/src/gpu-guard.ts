/**
 * Bound guest-driven virtio-gpu commands before Unkernel allocates for them.
 *
 * Unkernel's `VirtioGpu` allocates a 2D resource's host backing
 * (`new Uint8Array(width * height * 4)`) when it is put on the scanout, and
 * its `GpuRenderer` resizes the renderer's WebGL2 canvas to the scanout's
 * width and height before presenting. Both happen as the guest's commands are
 * processed, before any SDK getter (`machine.gpu.scanout`, `displayMode`) can
 * run. This module intercepts the command input at the low-level kernel's
 * virtio-gpu device (inline mode) and the raw renderer calls (in
 * `scanout.ts`) so an out-of-range size is refused before those allocations.
 */

import {
	MAX_SCANOUT_HEIGHT,
	MAX_SCANOUT_PIXELS,
	MAX_SCANOUT_WIDTH,
	validScanoutSize,
} from "./display-bounds.js";

const HDR = 24;
const GPU_CMD_RESOURCE_CREATE_2D = 257;
const GPU_CMD_SET_SCANOUT = 259;
const GPU_CMD_RESOURCE_CREATE_3D = 516;
const GPU_CMD_TRANSFER_TO_HOST_3D = 517;
const GPU_CMD_TRANSFER_FROM_HOST_3D = 518;

/** Virtio-gpu response code: invalid parameter. */
export const GPU_RESP_ERR_INVALID_PARAMETER = 4613;

export interface VirtqueueLike {
	read(chain: unknown, max?: number): Uint8Array;
}

export interface VirtioGpuLike {
	notify(q: VirtqueueLike): void;
	readonly scanoutMode?: unknown;
}

/** Find Unkernel's virtio-gpu device behind a KernelHandle (inline mode only). */
export function virtioGpuOf(handle: unknown): VirtioGpuLike | undefined {
	if (!handle || typeof handle !== "object") return undefined;
	const kernel = (handle as { kernel?: unknown }).kernel;
	if (!kernel || typeof kernel !== "object") return undefined;
	const gpu = (kernel as { gpu?: unknown }).gpu;
	return gpu && typeof gpu === "object" && typeof (gpu as VirtioGpuLike).notify === "function"
		? (gpu as VirtioGpuLike)
		: undefined;
}

/**
 * Rewrite an out-of-range create/scanout command to a harmless zero size.
 * The command keeps its type and header flags, so the device answers it with
 * its normal error/empty-scanout response and no allocation; valid commands
 * are returned untouched.
 */
export function boundVirtioGpuCommand(cmd: Uint8Array): Uint8Array {
	if (cmd.byteLength < HDR + 4) return cmd;
	const dv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength);
	const type = dv.getUint32(0, true);
	if (type === GPU_CMD_TRANSFER_TO_HOST_3D || type === GPU_CMD_TRANSFER_FROM_HOST_3D) {
		if (cmd.byteLength < 48) return cmd;
		const width = dv.getUint32(36, true);
		const height = dv.getUint32(40, true);
		const depth = dv.getUint32(44, true);
		if (
			width <= MAX_SCANOUT_WIDTH &&
			height <= MAX_SCANOUT_HEIGHT &&
			depth <= MAX_SCANOUT_HEIGHT &&
			width * height * depth <= MAX_SCANOUT_PIXELS
		) {
			return cmd;
		}
		const bounded = cmd.slice();
		const bdv = new DataView(bounded.buffer, bounded.byteOffset, bounded.byteLength);
		bdv.setUint32(36, 0, true);
		bdv.setUint32(40, 0, true);
		bdv.setUint32(44, 0, true);
		return bounded;
	}
	let widthAt: number;
	let heightAt: number;
	if (type === GPU_CMD_SET_SCANOUT || type === GPU_CMD_RESOURCE_CREATE_2D) {
		if (cmd.byteLength < 40) return cmd;
		widthAt = 32;
		heightAt = 36;
	} else if (type === GPU_CMD_RESOURCE_CREATE_3D) {
		if (cmd.byteLength < 48) return cmd;
		widthAt = 40;
		heightAt = 44;
	} else {
		return cmd;
	}
	const width = dv.getUint32(widthAt, true);
	const height = dv.getUint32(heightAt, true);
	// An out-of-range dimension is bounded even when the other is zero: a
	// zero/huge mix is not a harmless detach for RESOURCE_CREATE_3D.
	if (
		width <= MAX_SCANOUT_WIDTH &&
		height <= MAX_SCANOUT_HEIGHT &&
		width * height <= MAX_SCANOUT_PIXELS
	) {
		return cmd;
	}
	const bounded = cmd.slice();
	const bdv = new DataView(bounded.buffer, bounded.byteOffset, bounded.byteLength);
	bdv.setUint32(widthAt, 0, true);
	bdv.setUint32(heightAt, 0, true);
	return bounded;
}

const guarded = new WeakSet<object>();

/**
 * Wrap the inline kernel's virtio-gpu `notify(q)` so every readable command
 * passes through `boundVirtioGpuCommand` before VirtioGpu processes it. No-op
 * without an inline virtio-gpu device (worker mode has no host object here).
 */
export function guardVirtioGpu(handle: unknown): void {
	const gpu = virtioGpuOf(handle);
	if (!gpu || guarded.has(gpu)) return;
	guarded.add(gpu);
	const notify = gpu.notify.bind(gpu);
	gpu.notify = (q: VirtqueueLike) => {
		const read = q.read;
		q.read = function (this: VirtqueueLike, chain: unknown, max?: number): Uint8Array {
			return boundVirtioGpuCommand(read.call(this, chain, max));
		};
		try {
			notify(q);
		} finally {
			q.read = read;
		}
	};
}

/** True when a raw GpuRenderer command carries an out-of-range dimension. */
export function forbidRendererCommand(cmd: Uint8Array): string | undefined {
	if (cmd.byteLength < HDR + 4) return undefined;
	const dv = new DataView(cmd.buffer, cmd.byteOffset, cmd.byteLength);
	const type = dv.getUint32(0, true);
	if (type === GPU_CMD_SET_SCANOUT) {
		if (cmd.byteLength < 40) return undefined;
		const width = dv.getUint32(32, true);
		const height = dv.getUint32(36, true);
		if (!width || !height || validScanoutSize(width, height)) return undefined;
		return `SET_SCANOUT ${width}x${height}`;
	}
	if (type === GPU_CMD_RESOURCE_CREATE_3D) {
		if (cmd.byteLength < 48) return undefined;
		const width = dv.getUint32(40, true);
		const height = dv.getUint32(44, true);
		if (validScanoutSize(width, height)) return undefined;
		return `RESOURCE_CREATE_3D ${width}x${height}`;
	}
	if (type === GPU_CMD_TRANSFER_TO_HOST_3D || type === GPU_CMD_TRANSFER_FROM_HOST_3D) {
		if (cmd.byteLength < 48) return undefined;
		const width = dv.getUint32(36, true);
		const height = dv.getUint32(40, true);
		const depth = dv.getUint32(44, true);
		if (
			width <= MAX_SCANOUT_WIDTH &&
			height <= MAX_SCANOUT_HEIGHT &&
			depth <= MAX_SCANOUT_HEIGHT &&
			width * height * depth <= MAX_SCANOUT_PIXELS
		) {
			return undefined;
		}
		return `TRANSFER_3D ${width}x${height}x${depth}`;
	}
	return undefined;
}
