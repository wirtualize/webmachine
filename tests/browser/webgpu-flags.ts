/**
 * Chromium flags for headless software WebGPU on this Linux host.
 *
 * Default headless Chromium exposes `navigator.gpu` but `requestAdapter()`
 * returns null. These flags enable SwiftShader's Vulkan backend, which gives a
 * deterministic adapter for CI. Keep in sync with `scripts/probe-webgpu.mjs`
 * and `tests/bench/display.mjs`.
 *
 * Set `WM_WEBGPU_ARGS` (comma-separated) to run on real hardware instead, e.g.
 *
 *   WM_WEBGPU_ARGS=--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan
 *
 * The hardware path also needs a working Vulkan ICD for the GPU visible to
 * Chromium; on a host whose /etc/vulkan/icd.d is empty, point
 * `VK_ICD_FILENAMES` at the driver's ICD json.
 */
const DEFAULT_WEBGPU_ARGS = [
	"--enable-unsafe-webgpu",
	"--use-angle=swiftshader",
	"--enable-unsafe-swiftshader",
	"--use-vulkan=swiftshader",
	"--enable-features=Vulkan",
];

export const WEBGPU_ARGS = process.env.WM_WEBGPU_ARGS
	? process.env.WM_WEBGPU_ARGS.split(",")
			.map((flag) => flag.trim())
			.filter(Boolean)
	: DEFAULT_WEBGPU_ARGS;
