#!/usr/bin/env node
/**
 * WebGPU capability and presentation probe.
 *
 *   node scripts/probe-webgpu.mjs [--json] [--headful]
 *
 * Launches headless Chromium with the SwiftShader Vulkan flag set this
 * repository's tests use (override with WM_WEBGPU_ARGS for hardware):
 *
 *   --enable-unsafe-webgpu
 *   --use-angle=swiftshader
 *   --enable-unsafe-swiftshader
 *   --use-vulkan=swiftshader
 *   --enable-features=Vulkan
 *
 * Reports adapter/device facts, page-canvas and OffscreenCanvas presentation,
 * and verifies writeTexture + full-screen draw + copyTextureToBuffer readback
 * byte-for-byte against a known pattern. That readback is how the browser
 * tests verify rendering: a headless WebGPU page canvas can composite blank
 * even when the device works, so screenshots are not evidence.
 *
 * Exit codes: 0 verified, 1 readback mismatch, 2 no navigator.gpu, 3 no
 * adapter, 4 device request failed, 5 OffscreenCanvas presentation failed.
 */
import { createServer } from "node:http";
import { chromium } from "@playwright/test";

// Software by default (deterministic CI adapter). Set WM_WEBGPU_ARGS
// (comma-separated) to measure a real GPU, e.g.
// --enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan
const FLAGS = process.env.WM_WEBGPU_ARGS
	? process.env.WM_WEBGPU_ARGS.split(",")
			.map((flag) => flag.trim())
			.filter(Boolean)
	: [
			"--enable-unsafe-webgpu",
			"--use-angle=swiftshader",
			"--enable-unsafe-swiftshader",
			"--use-vulkan=swiftshader",
			"--enable-features=Vulkan",
		];

const asJson = process.argv.includes("--json");
const headful = process.argv.includes("--headful");

const page = `<!doctype html><meta charset="utf-8"><title>webgpu probe</title>
<canvas id="canvas" width="64" height="64"></canvas><script>
window.__probe = {
  async run() {
    const report = { secure: globalThis.isSecureContext, gpu: Boolean(navigator.gpu) };
    if (!navigator.gpu) return report;
    const adapter = await navigator.gpu.requestAdapter();
    report.adapter = adapter && {
      info: adapter.info ? {
        vendor: adapter.info.vendor, architecture: adapter.info.architecture,
        device: adapter.info.device, description: adapter.info.description,
      } : undefined,
      fallback: adapter.isFallbackAdapter,
      features: [...adapter.features],
      limits: {
        maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
        maxBufferSize: adapter.limits.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
        maxColorAttachmentBytesPerSample: adapter.limits.maxColorAttachmentBytesPerSample,
      },
    };
    if (!adapter) return report;
    let device;
    try { device = await adapter.requestDevice(); } catch (error) {
      report.deviceError = String(error); return report;
    }
    report.device = { features: [...device.features], maxTextureDimension2D: device.limits.maxTextureDimension2D };
    report.preferredCanvasFormat = navigator.gpu.getPreferredCanvasFormat();

    const presentation = {};
    const drawClear = async (context) => {
      const texture = context.getCurrentTexture();
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{
        view: texture.createView(), clearValue: { r: 0.2, g: 0.4, b: 0.6, a: 1 },
        loadOp: "clear", storeOp: "store",
      }]});
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
    };

    // Page canvas: may destroy the device or composite blank headless.
    try {
      const canvas = document.getElementById("canvas");
      const context = canvas.getContext("webgpu");
      if (!context) presentation.pageCanvas = { ok: false, error: "getContext('webgpu') returned null" };
      else {
        context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque" });
        await drawClear(context);
        presentation.pageCanvas = { ok: true, format: navigator.gpu.getPreferredCanvasFormat() };
      }
    } catch (error) {
      presentation.pageCanvas = { ok: false, error: String(error) };
    }

    // OffscreenCanvas: measured to work where the page canvas does not.
    try {
      const offscreen = new OffscreenCanvas(64, 64);
      const context = offscreen.getContext("webgpu");
      if (!context) presentation.offscreenCanvas = { ok: false, error: "getContext('webgpu') returned null" };
      else {
        context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque" });
        await drawClear(context);
        presentation.offscreenCanvas = { ok: true, format: navigator.gpu.getPreferredCanvasFormat() };
      }
    } catch (error) {
      presentation.offscreenCanvas = { ok: false, error: String(error) };
    }
    report.presentation = presentation;
    return report;
  },

  async verify() {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("no adapter");
    const device = await adapter.requestDevice();
    const format = "rgba8unorm";
    const width = 16, height = 16;
    const source = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      source[i] = (x * 16) & 255; source[i + 1] = (y * 16) & 255;
      source[i + 2] = (x * y * 7) & 255; source[i + 3] = 255;
    }
    const texture = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    device.queue.writeTexture({ texture }, source, { bytesPerRow: width * 4, rowsPerImage: height }, { width, height });

    const module = device.createShaderModule({ code: \`
      @group(0) @binding(0) var src: texture_2d<f32>;
      @group(0) @binding(1) var samp: sampler;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
        return vec4f(p[i], 0.0, 1.0);
      }
      @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
        let uv = pos.xy / vec2f(textureDimensions(src));
        let c = textureSampleLevel(src, samp, uv, 0.0);
        return vec4f(c.rgb, 1.0);
      }\` });
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto", vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
    });
    const sampler = device.createSampler({ magFilter: "nearest", minFilter: "nearest" });
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: sampler }],
    });
    const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipeline); pass.setBindGroup(0, bindGroup); pass.draw(3); pass.end();
    encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow, rowsPerImage: height }, { width, height });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buffer.getMappedRange());
    let maxChannelDiff = 0, channelsDifferent = 0;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        const expected = source[(y * width + x) * 4 + c];
        const actual = mapped[y * bytesPerRow + x * 4 + c];
        const diff = Math.abs(expected - actual);
        if (diff > maxChannelDiff) maxChannelDiff = diff;
        if (diff) channelsDifferent++;
      }
    }
    buffer.unmap();
    return { width, height, maxChannelDiff, channelsDifferent, bytesPerRow };
  },
};
</script>`;

const server = createServer((request, response) => {
	if (request.url === "/favicon.ico") {
		response.writeHead(204).end();
		return;
	}
	response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const url = `http://127.0.0.1:${port}/`;

let browser;
let exitCode = 0;
try {
	browser = await chromium.launch({ headless: !headful, args: FLAGS });
	const context = await browser.newContext();
	const tab = await context.newPage();
	const errors = [];
	tab.on("pageerror", (error) => errors.push(error.message));
	await tab.goto(url);

	const report = await tab.evaluate(() => window.__probe.run());
	report.browser = await browser.version();
	report.flags = FLAGS;
	report.pageErrors = errors;

	if (!report.gpu) exitCode = 2;
	else if (!report.adapter) exitCode = 3;
	else if (report.deviceError) exitCode = 4;

	let verification;
	if (exitCode === 0) {
		try {
			verification = await tab.evaluate(() => window.__probe.verify());
			if (verification.maxChannelDiff !== 0) exitCode = 1;
		} catch (error) {
			verification = { error: String(error) };
			exitCode = 1;
		}
	}
	if (exitCode === 0 && !report.presentation?.offscreenCanvas?.ok) exitCode = 5;
	report.verification = verification;
	report.exitCode = exitCode;

	if (asJson) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`browser:  ${report.browser}`);
		console.log(`secure:   ${report.secure}`);
		console.log(`gpu:      ${report.gpu ? "navigator.gpu present" : "absent"}`);
		if (report.adapter) {
			const info = report.adapter.info ?? {};
			const label = [info.vendor, info.device ?? info.architecture].filter(Boolean).join("/") || "unknown";
			console.log(
				`adapter:  ${label}${report.adapter.fallback ? " (fallback adapter)" : ""}` +
					`${FLAGS.includes("--use-vulkan=swiftshader") ? " [software: SwiftShader forced by flags]" : ""}`,
			);
			console.log(`features: ${report.adapter.features.join(", ") || "none"}`);
			console.log(`limits:   maxTextureDimension2D=${report.adapter.limits.maxTextureDimension2D} maxBufferSize=${report.adapter.limits.maxBufferSize}`);
			console.log(`format:   ${report.preferredCanvasFormat}`);
		} else if (report.gpu) {
			console.log("adapter:  none (requestAdapter returned null)");
		}
		if (report.presentation) {
			const line = (name) => {
				const p = report.presentation[name];
				return `${name}: ${p.ok ? "ok" : `FAILED — ${p.error}`}`;
			};
			console.log(line("pageCanvas"));
			console.log(line("offscreenCanvas"));
		}
		if (verification) {
			console.log(
				verification.error
					? `readback: FAILED — ${verification.error}`
					: `readback: ${verification.width}x${verification.height} maxChannelDiff=${verification.maxChannelDiff} channelsDifferent=${verification.channelsDifferent}`,
			);
		}
		console.log(`flags:    ${FLAGS.join(" ")}`);
		console.log(exitCode === 0 ? "result:   verified" : `result:   FAILED (exit ${exitCode})`);
	}
	process.exitCode = exitCode;
} finally {
	await browser?.close();
	server.close();
}
