#!/usr/bin/env node
/**
 * Display benchmark: 2D canvas versus WebGPU presentation at 640x480.
 *
 *   node tests/bench/display.mjs [--frames 600] [--mode both|2d|webgpu]
 *                                [--url http://127.0.0.1:4174] [--out bench/results]
 *
 * Boots Alpine with `glimmer` running, then times 600 rAF turns per path:
 *
 *   2d-reuse   machine.frame(reused) + new ImageData + putImageData
 *              (the demo's current fallback after the buffer-reuse change)
 *   2d-alloc   machine.frame() + new ImageData + putImageData
 *              (the path measured in docs/research/webgpu.md: 1.24 ms)
 *   webgpu     machine.frameView() + queue.writeTexture + full-screen draw
 *
 * The median is the CPU work inside one frame, not the rAF interval; fps is
 * measured over wall time. Each run verifies pixels: the 2D canvas contents
 * must equal machine.frame() byte for byte, and the WebGPU offscreen readback
 * must equal machine.frame() with maxChannelDiff 0. No timing is hardcoded and
 * a failed verification exits nonzero.
 *
 * By default the adapter is SwiftShader (software): the numbers then measure
 * CPU upload/validation and software rasterisation, not GPU throughput. Set
 * WM_WEBGPU_ARGS to the hardware flags (and VK_ICD_FILENAMES when the host has
 * no system Vulkan ICD) to measure a real GPU; report.adapter says which.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

// Keep in sync with tests/browser/webgpu-flags.ts and scripts/probe-webgpu.mjs.
// Software by default; set WM_WEBGPU_ARGS (comma-separated) for a real GPU.
const WEBGPU_ARGS = process.env.WM_WEBGPU_ARGS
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
const SOFTWARE_ADAPTER = WEBGPU_ARGS.includes("--use-vulkan=swiftshader");

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};

const frames = Number(option("frames", 600));
const requestedMode = option("mode", "both");
const externalUrl = option("url", "");
const outDir = join(root, option("out", "bench/results"));
const port = 4174;
const baseURL = externalUrl || `http://127.0.0.1:${port}`;
const alpinePath = join(root, "apps/web/public/distros/alpine.erofs");

if (!existsSync(alpinePath)) {
	console.error("Alpine image absent; run `pnpm setup` first.");
	process.exit(2);
}

function git(command) {
	try {
		return execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
}

async function waitForServer(url, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url);
			if (response.ok) return;
		} catch {
			// still starting
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`dev server did not start at ${url}`);
}

const server = externalUrl
	? undefined
	: spawn(
			"pnpm",
			["--filter", "@wirtualize/webmachine-web", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{ cwd: root, stdio: "ignore", detached: true },
		);

let browser;
const results = {};
const verification = {};
const pageInfo = {};
const notes = [];
let damage;

try {
	await waitForServer(baseURL);
	browser = await chromium.launch({ headless: true, args: WEBGPU_ARGS });
	const browserVersion = await browser.version();

	const modes = requestedMode === "both" ? ["2d", "webgpu"] : [requestedMode];
	for (const mode of modes) {
		const context = await browser.newContext();
		const page = await context.newPage();
		const pageErrors = [];
		page.on("pageerror", (error) => pageErrors.push(error.message));

		await page.goto(`${baseURL}/?persist=0&webgpu=${mode === "webgpu" ? 1 : 0}`);
		await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
		await page.getByRole("button", { name: "run glimmer" }).click();
		await page.waitForFunction(
			() => {
				const display = window.__webmachine?.machine?.displayMode;
				return display && display.width === 640 && display.height === 480;
			},
			undefined,
			{ timeout: 60_000 },
		);

		if (mode === "webgpu") {
			await page.waitForFunction(() => window.__webmachine?.display?.info().backend === "webgpu", undefined, {
				timeout: 60_000,
			});
		} else {
			await page.waitForFunction(() => window.__webmachine?.display?.info().backend === "2d", undefined, {
				timeout: 30_000,
			});
		}

		const info = await page.evaluate(() => window.__webmachine.display.info());
		pageInfo[mode] = info;
		const variants = mode === "webgpu" ? [undefined, "full", "offscreen"] : ["reuse", "alloc"];
		for (const variant of variants) {
			const label =
				mode === "webgpu"
					? variant === "offscreen"
						? "webgpu-offscreen"
						: variant === "full"
							? "webgpu-full"
							: "webgpu"
					: `2d-${variant}`;
			const result = await page.evaluate(
				([count, kind]) => window.__webmachine.display.bench(count, kind),
				[frames, variant],
			);
			results[label] = result;
			if (result.frames !== frames) notes.push(`${label}: completed ${result.frames}/${frames} frames`);
			if (result.distinctHashes < 2) notes.push(`${label}: frame content did not change; guest may not be animating`);
			const components =
				result.uploadMsAvg !== undefined
					? `  (upload ${result.uploadMsAvg.toFixed(3)} + draw ${result.drawMsAvg.toFixed(3)} ms)`
					: "";
			const uploads =
				result.partialUploads !== undefined
					? `  partial ${result.partialUploads} skip ${result.skippedUploads}` +
						`  ${(result.uploadedPixels / Math.max(1, result.presentedPixels) * 100).toFixed(1)}% px`
					: "";
			console.log(
				`${label.padEnd(15)} median ${result.medianMs.toFixed(3)} ms  p95 ${result.p95Ms.toFixed(3)} ms  ` +
					`max ${result.maxMs.toFixed(3)} ms  ${result.fps.toFixed(1)} fps  distinct ${result.distinctHashes}${components}${uploads}`,
			);
		}

		if (mode === "webgpu") {
			const verify = await page.evaluate(() => window.__webmachine.display.verify());
			verification.webgpu = verify;
			console.log(
				`webgpu verify: ok=${verify.ok} maxChannelDiff=${verify.maxChannelDiff} ` +
					`channelsDifferent=${verify.channelsDifferent} sampledColors=${verify.sampledColors} alpha0=${verify.transparentPixels}`,
			);
			if (!verify.ok || verify.maxChannelDiff !== 0 || (verify.sampledColors ?? 0) <= 20) {
				notes.push(`webgpu verification failed: ${JSON.stringify(verify)}`);
			}

			// Rectangle damage: a synthetic 640x480 scene with one 64x64 block
			// moving 3 px per frame, presented through the page's real
			// WebGPU presenter. `partial` lets damage tracking pick the
			// upload; `full` forces a whole-frame writeTexture and skips the
			// damage scan (the no-tracking baseline). Both are byte-checked.
			damage = { width: 640, height: 480, block: 64, step: 3, variants: {} };
			for (const variant of ["partial", "full"]) {
				const label = variant === "partial" ? "webgpu-damage" : "webgpu-damage-full";
				const result = await page.evaluate(
					([count, kind]) => window.__webmachine.display.benchDamage(count, kind),
					[frames, variant],
				);
				results[label] = result;
				damage.variants[variant] = result;
				const stats = result.stats;
				const bytesPerFrame = stats.uploadedPixels / Math.max(1, result.frames);
				console.log(
					`${label.padEnd(18)} median ${result.medianMs.toFixed(3)} ms  p95 ${result.p95Ms.toFixed(3)} ms  ` +
						`${result.fps.toFixed(1)} fps  uploaded ${bytesPerFrame.toFixed(0)} px/frame` +
						` (${(bytesPerFrame * 4 / 1024).toFixed(1)} KiB)  partial ${stats.partialUploads}/${result.frames}` +
						`  scan ${stats.medianDamageMs.toFixed(3)} ms  verify ${result.verification.maxChannelDiff}` +
						`  sourceDiff ${result.verification.sourceMaxByteDiff}`,
				);
				if (result.frames !== frames) notes.push(`${label}: completed ${result.frames}/${frames} frames`);
				if (result.distinctHashes < 2) notes.push(`${label}: frame content did not change`);
				if (!result.verification.ok || result.verification.maxChannelDiff !== 0) {
					notes.push(`${label}: byte check failed: ${JSON.stringify(result.verification)}`);
				}
				if (result.verification.sourceMaxByteDiff !== 0) {
					notes.push(
						`${label}: accumulated source texture differs from the last frame ` +
							`(${result.verification.sourcePixelsDifferent} pixels)`,
					);
				}
				if (variant === "partial") {
					// The first frame has no baseline; every later frame is a
					// small moving block, so all of them must be sub-rectangles.
					if (stats.partialUploads !== frames - 1) {
						notes.push(`${label}: ${stats.partialUploads} partial uploads, expected ${frames - 1}`);
					}
					if (stats.uploadedPixels > stats.presentedPixels * 0.1) {
						notes.push(`${label}: uploaded ${stats.uploadedPixels} px, expected < 10% of ${stats.presentedPixels}`);
					}
					if (stats.medianUploadPixels > (640 * 480) / 4) {
						notes.push(`${label}: median upload ${stats.medianUploadPixels} px is not a small rectangle`);
					}
				} else if (stats.partialUploads !== 0 || stats.uploadedPixels !== stats.presentedPixels) {
					notes.push(`${label}: forced full uploads must write every pixel (${JSON.stringify(stats)})`);
				}
			}
		} else {
			const verify = await page.evaluate(() => window.__webmachine.display.verify2d());
			verification["2d"] = verify;
			const sampled = verify.sampledColors;
			console.log(
				`2d verify: maxChannelDiff=${verify.maxChannelDiff} channelsDifferent=${verify.channelsDifferent} ` +
					`sampledColors=${sampled} frameView=${verify.frameView}`,
			);
			if (verify.maxChannelDiff !== 0 || sampled <= 20 || !verify.frameView) {
				notes.push(`2d verification failed: ${JSON.stringify(verify)}`);
			}
		}

		if (pageErrors.length) notes.push(`${mode}: page errors: ${pageErrors.join(" | ")}`);
		await context.close();
	}

	// Adapter facts come from the WebGPU page; keep one copy at the top level.
	const adapter = verification.webgpu?.adapter ?? pageInfo.webgpu?.adapter;
	const pass =
		notes.length === 0 &&
		Object.values(results).every((result) => result && result.frames === frames && result.distinctHashes >= 2) &&
		(verification.webgpu ? verification.webgpu.ok && verification.webgpu.maxChannelDiff === 0 : true) &&
		(verification["2d"] ? verification["2d"].maxChannelDiff === 0 : true) &&
		(damage
			? Boolean(damage.variants.partial?.verification.ok && damage.variants.full?.verification.ok)
			: true);

	const report = {
		schema: "wm-display-bench/1",
		generatedAt: new Date().toISOString(),
		git: { branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), commit: git(["rev-parse", "HEAD"]), dirty: Boolean(git(["status", "--porcelain"])) },
		host: {
			cpu: cpus()[0]?.model ?? "unknown",
			threads: cpus().length,
			memoryMiB: Math.round(totalmem() / 1024 / 1024),
			platform: process.platform,
			node: process.version,
		},
		browser: browserVersion,
		flags: WEBGPU_ARGS,
		adapter,
		adapterNote: SOFTWARE_ADAPTER
			? "SwiftShader via launch flags: software rasterisation, not GPU performance"
			: "hardware adapter; launch flags in report.flags (no SwiftShader)",
		config: { width: 640, height: 480, frames, mode: requestedMode },
		results,
		verification,
		...(damage ? { damage } : {}),
		notes,
		pass,
	};

	await mkdir(outDir, { recursive: true });
	const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
	const file = join(outDir, `${stamp}-display-webgpu.json`);
	await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);

	const twoD = results["2d-reuse"];
	const gpu = results.webgpu;
	const offscreen = results["webgpu-offscreen"];
	console.log("");
	console.log(`frames   ${frames} at 640x480`);
	console.log(`browser  ${browserVersion}`);
	console.log(
		`adapter  ${adapter?.vendor ?? "?"}/${adapter?.device ?? adapter?.architecture ?? "?"} ` +
			`(${SOFTWARE_ADAPTER ? "software: SwiftShader" : "hardware"})`,
	);
	console.log(`flags    ${WEBGPU_ARGS.join(" ")}`);
	console.log("");
	console.log("path        median ms   p95 ms   max ms     fps   maxChannelDiff");
	const row = (label, result, diff) =>
		`${label.padEnd(10)} ${result.medianMs.toFixed(3).padStart(9)} ${result.p95Ms.toFixed(3).padStart(8)} ` +
		`${result.maxMs.toFixed(3).padStart(8)} ${result.fps.toFixed(1).padStart(7)} ${String(diff).padStart(15)}`;
	if (results["2d-alloc"]) console.log(row("2d-alloc", results["2d-alloc"], verification["2d"].maxChannelDiff));
	if (twoD) console.log(row("2d-reuse", twoD, verification["2d"].maxChannelDiff));
	if (gpu) console.log(row("webgpu", gpu, verification.webgpu.maxChannelDiff));
	if (results["webgpu-full"]) console.log(row("webgpu-full", results["webgpu-full"], verification.webgpu.maxChannelDiff));
	if (offscreen) console.log(row("wgpu-offscr", offscreen, verification.webgpu.maxChannelDiff));
	if (twoD && gpu) console.log(`webgpu/2d-reuse work-time ratio: ${(gpu.medianMs / twoD.medianMs).toFixed(2)}x`);
	if (gpu && results["webgpu-full"]) {
		console.log(`damage-tracking overhead on glimmer frames: ${(gpu.medianMs / results["webgpu-full"].medianMs).toFixed(2)}x`);
	}
	if (damage) {
		const partial = damage.variants.partial;
		const full = damage.variants.full;
		console.log("");
		console.log(
			`damage      ${damage.width}x${damage.height}, ${damage.block}x${damage.block} block moving ${damage.step} px/frame`,
		);
		if (partial && full) {
			const perFrame = (result) => result.stats.uploadedPixels / Math.max(1, result.frames);
			console.log(
				`  partial   median ${partial.medianMs.toFixed(3)} ms  ${perFrame(partial).toFixed(0)} px/frame uploaded` +
					`  (${partial.stats.partialUploads}/${partial.frames} sub-rects)  maxChannelDiff ${partial.verification.maxChannelDiff}`,
			);
			console.log(
				`  full      median ${full.medianMs.toFixed(3)} ms  ${perFrame(full).toFixed(0)} px/frame uploaded` +
					`  (0 sub-rects)  maxChannelDiff ${full.verification.maxChannelDiff}`,
			);
			console.log(
				`  upload ratio ${(perFrame(partial) / Math.max(1, perFrame(full))).toFixed(4)} px` +
					`  time ratio ${(partial.medianMs / full.medianMs).toFixed(2)}x  scan ${partial.stats.medianDamageMs.toFixed(3)} ms/frame`,
			);
		}
	}
	console.log("");
	console.log(`wrote ${file}`);
	console.log(pass ? "result:   verified" : `result:   FAILED — ${notes.join("; ")}`);
	process.exitCode = pass ? 0 : 1;
} finally {
	await browser?.close();
	if (server) {
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch {
			// already gone
		}
	}
}
