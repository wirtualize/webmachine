/**
 * Native SIMD damage scan for `FrameDamageTracker`.
 *
 * Comparing two 1080p XRGB8888 frames in JavaScript reads ~16 MB per frame and
 * measured ~11–16 ms on the software host — more than the `writeTexture` the
 * damage rectangle is meant to save. This module embeds a 496-byte
 * WebAssembly module that compares two frames with SIMD (`v128` loads and
 * `i32x4.ne`, 16 bytes per step) and returns the bounding box of changed
 * pixels. The baseline and the frame being compared live in one
 * `WebAssembly.Memory`: the tracker copies the borrowed view into the unused
 * slot (a native memcpy, ~1.5 ms at 1080p), scans it against the baseline slot,
 * and swaps the slots on commit instead of copying the baseline again.
 *
 * The module imports `env.memory` and exports
 *
 *   scan(base, current, stride, width, height, largeArea, result) -> i32
 *
 * It scans `height` rows of `width * 4` visible bytes at `stride` byte pitch
 * (4-byte-aligned buffers and stride; the tracker's word-aligned path; the
 * last row may stop after `width * 4` bytes). It writes the half-open pixel
 * bounding box `[minX, maxX, minY, maxY]` to `result` (`maxY = -1` when
 * nothing changed) and returns 1 as soon as the box reaches `largeArea`,
 * otherwise 0. `scripts/build-damage-scan-wasm.mjs` is the source of the
 * bytes; `apps/web/test/damage-scan.test.ts` cross-checks the module against a
 * byte-by-byte reference.
 *
 * Engines without wasm SIMD fail `WebAssembly.validate` (or instantiation);
 * the tracker then falls back to its JavaScript scan, so correctness never
 * depends on the module being available. `FrameDamageTracker.engine` reports
 * the engine that performed the most recent scan (`"wasm"` or `"js"`), which
 * is what `display.info().damageScan` and the display benchmark expose.
 */

/** Engine that actually performed a damage scan. */
export type DamageScanEngine = "wasm" | "js";

/** Byte layout of one wasm damage-scan memory, or undefined when it cannot be expressed. */
export interface DamageScanLayout {
	/** 16-byte-aligned bytes per frame slot (two slots live in the memory). */
	slotBytes: number;
	/** Offset of the 16-byte result block after both slots. */
	resultOffset: number;
	/** 64 KiB pages to allocate. */
	pages: number;
}

/**
 * Compute the wasm memory layout for a frame of `expected` bytes using safe
 * integer math. Returns undefined for non-finite/unsafe lengths or frames
 * whose two slots would exceed the wasm32 4 GiB memory limit, so the caller
 * can fall back to the JavaScript scan instead of wrapping a 32-bit offset.
 */
export function damageScanLayout(expected: number): DamageScanLayout | undefined {
	if (!Number.isSafeInteger(expected) || expected <= 0) return undefined;
	const slotBytes = Math.ceil(expected / 16) * 16;
	if (!Number.isSafeInteger(slotBytes) || slotBytes < expected) return undefined;
	const resultOffset = slotBytes * 2;
	const total = resultOffset + 16;
	if (!Number.isSafeInteger(resultOffset) || !Number.isSafeInteger(total)) return undefined;
	const pages = Math.ceil(total / 65536);
	if (!Number.isSafeInteger(pages) || pages <= 0 || pages > 65536) return undefined;
	return { slotBytes, resultOffset, pages };
}

/** A compiled damage-scan module plus the memory it imports. */
export interface WasmDamageScan {
	readonly memory: WebAssembly.Memory;
	scan(
		base: number,
		current: number,
		stride: number,
		width: number,
		height: number,
		largeArea: number,
		result: number,
	): number;
}

/** Base64 of the assembled module (see scripts/build-damage-scan-wasm.mjs). */
const DAMAGE_SCAN_WASM_BASE64 =
	"AGFzbQEAAAABDAFgB39/f39/f38BfwIPAQNlbnYGbWVtb3J5AgABAwIBAAcIAQRzY2FuAAAKuAMBtQMCDX8DeyADIQdBfyEIIAQhCUF/IQogA0ECdCEMQQAhCwJAA0AgCyAETg0BIAEgCyACbGohDiAAIAsgAmxqIQ9BACEN/QwAAAAAAAAAAAAAAAAAAAAAIRYCQANAIA1BEGogDEoNASAOIA1q/QAAACEUIA8gDWr9AAAAIRUgFiAUIBX9OP1QIRYgDUEQaiENDAALC0EAIRICQANAIA1BBGogDEoNASASIA4gDWooAgAgDyANaigCAHNyIRIgDUEEaiENDAALCyASIBb9U3JFBEAgC0EBaiELDAELQQAhDQJAA0AgDSAMTg0BIA4gDWooAgAgDyANaigCAEcNASANQQRqIQ0MAAsLIA1BAnYhECAMQQRrIQ0CQANAIA0gEEECdEwNASAOIA1qKAIAIA8gDWooAgBHDQEgDUEEayENDAALCyANQQJ2IREgECAHSARAIBAhBwsgEUEBaiITIAhKBEAgEyEICyALIAlIBEAgCyEJCyALIQogCiAJa0EBaiAIIAdrbCAFTgRAQQEPCyALQQFqIQsMAAsLIAYgBzYCACAGIAg2AgQgBiAJNgIIIAYgCjYCDEEACw==";

let cached: WebAssembly.Module | null | undefined;

/** The embedded module bytes (decoded once per call; used by tests). */
export function damageScanBytes(): Uint8Array<ArrayBuffer> {
	const binary = atob(DAMAGE_SCAN_WASM_BASE64);
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/** Compile the embedded module once, or return undefined when wasm SIMD is unsupported. */
export function loadDamageScanModule(): WebAssembly.Module | undefined {
	if (cached !== undefined) return cached ?? undefined;
	try {
		const bytes = damageScanBytes();
		cached = WebAssembly.validate(bytes) ? new WebAssembly.Module(bytes) : null;
	} catch {
		cached = null;
	}
	return cached ?? undefined;
}

/** Instantiate the scan over a fresh memory of `pages` 64 KiB pages. */
export function instantiateDamageScan(module: WebAssembly.Module, pages: number): WasmDamageScan {
	const memory = new WebAssembly.Memory({ initial: pages });
	const instance = new WebAssembly.Instance(module, { env: { memory } });
	const scan = instance.exports.scan;
	if (typeof scan !== "function") throw new Error("damage scan module has no scan export");
	return { memory, scan: scan as WasmDamageScan["scan"] };
}

