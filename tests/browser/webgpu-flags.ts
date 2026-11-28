/**
 * Chromium flags for headless software WebGPU on this Linux host.
 *
 * Default headless Chromium exposes `navigator.gpu` but `requestAdapter()`
 * returns null. These flags enable SwiftShader's Vulkan backend, which gives a
 * deterministic adapter for CI. Keep in sync with `scripts/probe-webgpu.mjs`.
 */
export const WEBGPU_ARGS = [
	"--enable-unsafe-webgpu",
	"--use-angle=swiftshader",
	"--enable-unsafe-swiftshader",
	"--use-vulkan=swiftshader",
	"--enable-features=Vulkan",
];
