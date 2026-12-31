#!/usr/bin/env node
/**
 * Display benchmark: 2D canvas versus WebGPU presentation.
 *
 *   node tests/bench/display.mjs [--frames 600] [--mode both|2d|webgpu]
 *                                [--sizes 640x480,1280x720,1920x1080]
 *                                [--url http://127.0.0.1:4174] [--out bench/results]
 *
 * Boots Alpine with `glimmer` running, then times 600 rAF turns per path:
 *
 *   2d-reuse   machine.frame(reused) + new ImageData + putImageData
 *              (whole-frame 2D, reusing the RGBA buffer)
 *   2d-alloc   machine.frame() + new ImageData + putImageData
 *              (whole-frame 2D allocating a buffer each frame)
 *   2d-damage  frameView() + damage rectangle + putImageData(x, y)
 *   webgpu     frameView() + damage rectangle + queue.writeTexture + draw
 *   webgpu-full  forced whole-frame writeTexture, no damage scan
 *
 * Then, for every `--sizes` entry, it drives a synthetic 64x64 block moving
 * 3 px/frame through both paths with damage tracking and with forced
 * whole-frame writes, so 640x480, 1280x720 and 1920x1080 are measured on the
 * same harness. Each run verifies its own pixels: the 2D canvas must equal
 * the expected RGBA, and the WebGPU offscreen readback plus accumulated source
 * texture must equal the frame with maxChannelDiff 0. No timing is hardcoded
 * and a failed verification exits nonzero.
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
const sizes = option("sizes", "640x480,1280x720,1920x1080")
	.split(",")
	.map((entry) => entry.trim())
	.filter(Boolean)
	.map((entry) => {
		const [width, height] = entry.split("x").map(Number);
		if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
			throw new Error(`bad --sizes entry ${entry}`);
		}
		return { width, height };
	});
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
const synthetic = {};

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
		const variants = mode === "webgpu" ? [undefined, "full", "offscreen"] : ["reuse", "alloc", "damage"];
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

		// 720p+ presentation: the same synthetic moving-block scene at each
		// configured size on this mode's own path. The 640x480 entry also gives
		// the 2D path a damage benchmark (the guest glimmer scene only runs at
		// 640x480 and the WebGPU damage block above covers it there).
		for (const { width, height } of sizes) {
			for (const variant of ["partial", "full"]) {
				const label = `${mode}-${width}x${height}-${variant}`;
				const result = await page.evaluate(
					([count, kind, w, h, how]) =>
						window.__webmachine.display.benchSynthetic(count, {
							path: kind === "webgpu" ? "webgpu" : "2d",
							width: w,
							height: h,
							variant: how,
						}),
					[frames, mode, width, height, variant],
				);
				synthetic[label] = result;
				const perFrame = result.stats.uploadedPixels / Math.max(1, result.frames);
				const sourceDiff =
					result.verification.sourceMaxByteDiff !== undefined
						? `  sourceDiff ${result.verification.sourceMaxByteDiff}`
						: "";
				console.log(
					`${label.padEnd(26)} median ${result.medianMs.toFixed(3)} ms  p95 ${result.p95Ms.toFixed(3)} ms  ` +
						`${result.fps.toFixed(1)} fps  ${perFrame.toFixed(0)} px/frame (${((perFrame * 4) / 1024).toFixed(1)} KiB)  ` +
						`partial ${result.stats.partialUploads}/${result.frames}  scan ${result.stats.medianDamageMs.toFixed(3)} ms  ` +
						`maxChannelDiff ${result.verification.maxChannelDiff}${sourceDiff}`,
				);
				const area = width * height;
				if (result.frames !== frames) notes.push(`${label}: completed ${result.frames}/${frames} frames`);
				if (result.distinctHashes < 2) notes.push(`${label}: frame content did not change`);
				if (!result.verification.ok || result.verification.maxChannelDiff !== 0) {
					notes.push(`${label}: byte check failed: ${JSON.stringify(result.verification)}`);
				}
				if (result.verification.sourceMaxByteDiff !== undefined && result.verification.sourceMaxByteDiff !== 0) {
					notes.push(`${label}: accumulated source texture differs from the last frame`);
				}
				if (variant === "partial") {
					if (result.stats.partialUploads !== frames - 1) {
						notes.push(`${label}: ${result.stats.partialUploads} partial uploads, expected ${frames - 1}`);
					}
					if (result.stats.uploadedPixels > result.stats.presentedPixels * 0.1) {
						notes.push(`${label}: uploaded ${result.stats.uploadedPixels} px, expected < 10% of ${result.stats.presentedPixels}`);
					}
					if (result.stats.medianUploadPixels > area / 4) {
						notes.push(`${label}: median upload ${result.stats.medianUploadPixels} px is not a small rectangle`);
					}
				} else if (result.stats.partialUploads !== 0 || result.stats.uploadedPixels !== result.stats.presentedPixels) {
					notes.push(`${label}: forced full uploads must write every pixel`);
				}
			}
		}

		// Re-read after the benchmark frames so the report records the engine
		// that actually scanned them rather than module availability.
		pageInfo[mode] = await page.evaluate(() => window.__webmachine.display.info());

		if (pageErrors.length) notes.push(`${mode}: page errors: ${pageErrors.join(" | ")}`);
		await context.close();
	}

	// Adapter facts come from the WebGPU page; keep one copy at the top level.
	const adapter = verification.webgpu?.adapter ?? pageInfo.webgpu?.adapter;
	const damageScan = pageInfo.webgpu?.damageScan ?? pageInfo["2d"]?.damageScan ?? null;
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
		damageScan,
		adapterNote: SOFTWARE_ADAPTER
			? "SwiftShader via launch flags: software rasterisation, not GPU performance"
			: "hardware adapter; launch flags in report.flags (no SwiftShader)",
		config: { width: 640, height: 480, frames, mode: requestedMode, sizes },
		results,
		verification,
		...(damage ? { damage } : {}),
		...(Object.keys(synthetic).length ? { synthetic } : {}),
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
	console.log(`scan     ${damageScan ?? "?"}`);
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
	if (Object.keys(synthetic).length) {
		console.log("");
		console.log("synthetic moving block: damage vs forced full, byte-exact per run");
		console.log("path   size        variant   median ms   px/frame   upload%   time vs full");
		for (const { width, height } of sizes) {
			for (const mode of requestedMode === "both" ? ["2d", "webgpu"] : [requestedMode]) {
				const partial = synthetic[`${mode}-${width}x${height}-partial`];
				const full = synthetic[`${mode}-${width}x${height}-full`];
				if (!partial || !full) continue;
				const perFrame = (result) => result.stats.uploadedPixels / Math.max(1, result.frames);
				const ratio = (perFrame(partial) / Math.max(1, perFrame(full))) * 100;
				console.log(
					`${mode.padEnd(6)} ${`${width}x${height}`.padEnd(11)} partial  ${partial.medianMs.toFixed(3).padStart(9)} ` +
						`${perFrame(partial).toFixed(0).padStart(10)} ${ratio.toFixed(1).padStart(8)}% ` +
						`${(partial.medianMs / full.medianMs).toFixed(2).padStart(12)}x`,
				);
				console.log(
					`${"".padEnd(6)} ${"".padEnd(11)} full     ${full.medianMs.toFixed(3).padStart(9)} ` +
						`${perFrame(full).toFixed(0).padStart(10)} ${(100).toFixed(1).padStart(8)}% ` +
						`${(1).toFixed(2).padStart(12)}x`,
				);
			}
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
