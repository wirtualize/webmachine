#!/usr/bin/env node
/**
 * Guest GL presentation benchmark: an unmodified KMS client on the page.
 *
 *   node tests/bench/guest-gl.mjs --profile DIR [--seconds 10]
 *                                 [--sizes 640x480,1280x720] [--out bench/results]
 *
 * Boots Debian with a virtio-gpu device, runs Debian's own `kmscube` on the
 * KMS scanout at each size and presents its frames in one visible canvas per
 * variant:
 *
 *   bitmap-2d        drawFrame(): the scanout's ImageBitmap into a 2D canvas
 *   bitmaprenderer   image() of the scanout, transferFromImageBitmap()
 *   webgpu-external  image() of the scanout, copyExternalImageToTexture()
 *                    into a WebGPU canvas (only with an adapter)
 *   readback-2d      frame(): GPU readback, then putImageData()
 *
 * and then boots again without `gl`, where the same `kmscube` renders with
 * Mesa's llvmpipe in the guest and its dumb buffers are presented by
 * putImageData(). Every variant runs `--seconds` after a warm-up. A frame
 * counts when the guest presented a new one and the presentation call
 * actually drew it. Presented FPS is capped by requestAnimationFrame, so the
 * time inside the presenting call is the discriminating metric. Each variant
 * is also sampled from the canvas twice to prove it is non-blank and changes.
 *
 * The packages come from the network the first time (test Wisp relay); the
 * profile directory keeps them. Set WM_WEBGPU_ARGS for a real GPU: every
 * result carries the WebGL renderer string and whether the page and guest
 * renderers are software.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, loadavg, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const seconds = Number(option("seconds", 10));
const sizes = option("sizes", "640x480,1280x720").split(",");
const profile = option("profile", "");
const outDir = resolve(root, option("out", "bench/results"));
const port = Number(process.env.WM_TEST_PORT ?? 4173);
const wispPort = Number(process.env.WM_WISP_PORT ?? 6001);
const chromiumArgs = (process.env.WM_WEBGPU_ARGS ?? "").split(",").map((flag) => flag.trim()).filter(Boolean);

if (!profile) {
	console.error("--profile DIR is required: it keeps the guest's installed packages between runs");
	process.exit(2);
}
if (!existsSync(join(root, "apps/web/public/distros/debian.erofs"))) {
	console.error("Debian image absent; run `node scripts/fetch-distro.mjs debian` first.");
	process.exit(2);
}

const servers = [];
function serve(command, commandArgs) {
	servers.push(spawn(command, commandArgs, { cwd: root, stdio: "ignore", detached: true }));
}

async function waitForServer(url) {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		if (await fetch(url).then((response) => response.ok, () => false)) return;
		await new Promise((done) => setTimeout(done, 250));
	}
	throw new Error(`no server at ${url}`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function boot(context, size, gl) {
	const page = context.pages()[0] ?? (await context.newPage());
	const query = `distro=debian&persist=1&mem=1024&gpu=1&display=${size}${gl ? "&gl=1" : ""}`;
	await page.goto(`http://127.0.0.1:${port}/?${query}&wisp=${encodeURIComponent(`ws://127.0.0.1:${wispPort}`)}`);
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 180_000 });
	return page;
}

function guest(page, command, timeout = 60_000) {
	return page.evaluate(
		async ([line, ms]) => {
			const result = await window.__webmachine.machine.exec("sh", ["-c", line], { timeout: ms });
			return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
		},
		[command, timeout],
	);
}

async function startCube(page) {
	// kmscube quits when its stdin becomes readable, so it gets a silent pipe.
	await guest(page, "setsid nohup sh -c 'sleep 100000 | exec kmscube' > /tmp/kmscube.log 2>&1 < /dev/null &");
	await page.waitForFunction(
		() => {
			const machine = window.__webmachine.machine;
			return (machine.gpu?.scanout?.seq ?? 0) > 5 || (!machine.gpu && machine.stats()?.gpu?.flushes > 5);
		},
		undefined,
		{ timeout: 120_000 },
	);
	// The app's own loop would present every frame a second time.
	await page.click("#tab-tty");
	await sleep(3_000);
}

/** Runs in the page: present on a canvas of its own for `ms` and time it. */
async function measure([variant, ms]) {
	const machine = window.__webmachine.machine;
	const gpu = machine.kernel.gl?.gpu;
	const mode = machine.displayMode;
	const pipelines = {
		"bitmap-2d": "virgl texture -> ImageBitmap -> 2D drawImage",
		bitmaprenderer: "virgl texture -> ImageBitmap -> bitmaprenderer",
		"webgpu-external": "virgl texture -> ImageBitmap -> copyExternalImageToTexture",
		"readback-2d": "virgl texture -> CPU readback -> putImageData",
		"dumb-buffer-2d": "guest llvmpipe -> KMS dumb buffer -> CPU frame -> putImageData",
	};
	const pipeline = pipelines[variant] ?? null;
	const canvas = document.createElement("canvas");
	canvas.width = mode.width;
	canvas.height = mode.height;
	canvas.style.cssText = "position:fixed;left:0;top:0;z-index:1000";
	document.body.append(canvas);
	const seqNow = () => (gpu?.scanout ? gpu.scanout.seq : machine.stats().gpu.flushes);

	let present;
	let teardown = () => {};
	let adapterInfo = null;
	let device = null;
	if (variant === "bitmap-2d") {
		const context = canvas.getContext("2d", { alpha: false });
		context.globalCompositeOperation = "copy";
		present = () => gpu.drawFrame(context, true) === true;
	} else if (variant === "bitmaprenderer") {
		const context = canvas.getContext("bitmaprenderer", { alpha: false });
		present = () => {
			context.transferFromImageBitmap(gpu.image(gpu.scanout.resource, { opaque: true }));
			return true;
		};
	} else if (variant === "webgpu-external") {
		const adapter = await navigator.gpu?.requestAdapter();
		if (!adapter) {
			canvas.remove();
			return { variant, pipeline, skipped: "no WebGPU adapter", adapter: null };
		}
		const info = adapter.info ?? (typeof adapter.requestAdapterInfo === "function" ? await adapter.requestAdapterInfo() : null);
		adapterInfo = info
			? {
					vendor: info.vendor ?? null,
					architecture: info.architecture ?? null,
					device: info.device ?? null,
					description: info.description ?? null,
				}
			: null;
		device = await adapter.requestDevice();
		const context = canvas.getContext("webgpu");
		context.configure({
			device,
			format: "rgba8unorm",
			usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
			alphaMode: "opaque",
		});
		present = () => {
			const source = gpu.image(gpu.scanout.resource, { opaque: true });
			device.queue.copyExternalImageToTexture({ source }, { texture: context.getCurrentTexture() }, [mode.width, mode.height]);
			source.close();
			return true;
		};
		teardown = () => device.destroy();
	} else {
		const context = canvas.getContext("2d", { alpha: false });
		let buffer;
		present = () => {
			const frame = machine.frame(buffer);
			buffer = frame.data;
			context.putImageData(new ImageData(frame.data, frame.width, frame.height), 0, 0);
			return true;
		};
	}

	const calls = [];
	const intervals = [];
	const start = performance.now();
	const firstSeq = seqNow();
	let seq = firstSeq;
	let last;
	let turns = 0;
	let skippedGuestFrames = 0;
	await new Promise((done, fail) => {
		const tick = () => {
			const now = performance.now();
			if (now - start >= ms) return done();
			turns++;
			try {
				const next = seqNow();
				if (next !== seq) {
					const skipped = next - seq - 1;
					if (skipped > 0) skippedGuestFrames += skipped;
					seq = next;
					const before = performance.now();
					const drawn = present();
					const after = performance.now();
					if (drawn !== false) {
						calls.push(after - before);
						if (last !== undefined) intervals.push(now - last);
						last = now;
					}
				}
			} catch (error) {
				return fail(error);
			}
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
	});
	const elapsed = performance.now() - start;
	const finalSeq = seqNow();
	if (finalSeq - seq - 1 > 0) skippedGuestFrames += finalSeq - seq - 1;
	const guestFrames = finalSeq - firstSeq;

	const sampleCanvas = async () => {
		// Refresh with a new guest frame so the two samples compare animation.
		if (seqNow() !== seq || variant === "webgpu-external") {
			seq = seqNow();
			present();
			if (device) await device.queue.onSubmittedWorkDone();
		}
		const offscreen = document.createElement("canvas");
		offscreen.width = 64;
		offscreen.height = 48;
		const context2d = offscreen.getContext("2d", { willReadFrequently: true });
		context2d.drawImage(canvas, 0, 0, 64, 48);
		const data = context2d.getImageData(0, 0, 64, 48).data;
		let hash = 2166136261;
		for (let i = 0; i < data.length; i++) {
			hash ^= data[i];
			hash = Math.imul(hash, 16777619);
		}
		let nonBlank = false;
		for (let i = 4; i < data.length; i += 4) {
			if (data[i] !== data[0] || data[i + 1] !== data[1] || data[i + 2] !== data[2]) {
				nonBlank = true;
				break;
			}
		}
		return { hash: (hash >>> 0).toString(16).padStart(8, "0"), nonBlank };
	};
	let canvasCheck;
	try {
		const first = await sampleCanvas();
		await new Promise((done) => setTimeout(done, 150));
		const second = await sampleCanvas();
		canvasCheck = {
			nonBlank: first.nonBlank && second.nonBlank,
			changed: first.hash !== second.hash,
			hashes: [first.hash, second.hash],
		};
	} catch (error) {
		canvasCheck = { nonBlank: false, changed: false, hashes: [], error: String(error?.message ?? error) };
	}
	teardown();
	canvas.remove();
	const at = (values, q) => {
		const sorted = [...values].sort((a, b) => a - b);
		return sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(3)) : null;
	};
	return {
		variant,
		pipeline,
		...(variant === "webgpu-external" ? { adapter: adapterInfo } : {}),
		guestFps: Number(((guestFrames * 1000) / elapsed).toFixed(2)),
		presentedFps: Number(((calls.length * 1000) / elapsed).toFixed(2)),
		rafFps: Number(((turns * 1000) / elapsed).toFixed(2)),
		frames: calls.length,
		skippedGuestFrames,
		mainThreadMs: { median: at(calls, 0.5), p95: at(calls, 0.95) },
		frameIntervalMs: { median: at(intervals, 0.5), p95: at(intervals, 0.95) },
		canvasCheck,
	};
}

const git = (...command) => execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
const report = {
	schema: "wm-guest-gl/2",
	generatedAt: new Date().toISOString(),
	commit: git("rev-parse", "HEAD"),
	dirty: git("status", "--porcelain") !== "",
	host: { cpu: cpus()[0]?.model, threads: cpus().length, memoryMiB: Math.round(totalmem() / 1048576), loadavg: loadavg() },
	chromiumArgs,
	seconds,
	app: "kmscube (Debian package, unmodified)",
	packages: "",
	note: "presentedFps is capped by requestAnimationFrame (see rafFps), so mainThreadMs is the discriminating metric between presentation pipelines; hardware is false whenever either renderer is software.",
	runs: [],
};
const problems = [];
const warnings = [];
const softwareRenderer = /SwiftShader|llvmpipe|softpipe|Basic Render/i;
let context;
try {
	serve("pnpm", ["--filter", "@wirtualize/webmachine-web", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"]);
	serve("pnpm", ["exec", "wisp-js-server", "-P", String(wispPort), "-L", "NONE"]);
	await waitForServer(`http://127.0.0.1:${port}/`);
	context = await chromium.launchPersistentContext(resolve(profile), {
		headless: true,
		args: chromiumArgs,
		viewport: { width: 1440, height: 900 },
	});
	report.chromium = context.browser()?.version() ?? null;

	for (const gl of [true, false]) {
		for (const size of sizes) {
			const page = await boot(context, size, gl);
			if ((await guest(page, "command -v kmscube")).exitCode !== 0) {
				const apt = "sudo env DEBIAN_FRONTEND=noninteractive apt-get";
				const install = await guest(
					page,
					`${apt} update -qq && ${apt} install -y --no-install-recommends mesa-utils libegl-mesa0 libgles2 kmscube && sync`,
					900_000,
				);
				if (install.exitCode !== 0) throw new Error(`apt-get: ${install.stderr}`);
			}
			report.packages ||= (
				await guest(page, "dpkg-query -W -f='${Package} ${Version}\\n' kmscube libegl-mesa0 libgl1-mesa-dri")
			).stdout.trim();
			const loadBefore = loadavg();
			await startCube(page);
			const log = (await guest(page, "cat /tmp/kmscube.log")).stdout;
			const guestRenderer = /renderer: "(.*)"/.exec(log)?.[1] ?? null;
			const webgl = await page.evaluate(() => window.__webmachine.machine.gl?.webgl ?? null);
			const pageRendererSoftware = softwareRenderer.test(webgl ?? "");
			const guestRendererSoftware = softwareRenderer.test(guestRenderer ?? "");
			const run = {
				size,
				gl,
				mode: await page.evaluate(() => window.__webmachine.machine.displayMode),
				guestRenderer,
				webgl,
				pageRendererSoftware,
				guestRendererSoftware,
				hardware: gl && !pageRendererSoftware && !guestRendererSoftware,
				variants: [],
			};
			if (`${run.mode?.width}x${run.mode?.height}` !== size) problems.push(`${size}: the guest chose ${JSON.stringify(run.mode)}`);
			if (gl && !/virgl/i.test(guestRenderer ?? "")) {
				problems.push(`${size}: gl=1 but guest renderer ${JSON.stringify(guestRenderer)} does not contain virgl`);
			}
			for (const variant of gl ? ["bitmap-2d", "bitmaprenderer", "webgpu-external", "readback-2d"] : ["dumb-buffer-2d"]) {
				await page.evaluate(measure, [variant, 1_000]);
				const result = await page.evaluate(measure, [variant, seconds * 1_000]);
				run.variants.push(result);
				if (!result.skipped) {
					if (result.frames < 2) problems.push(`${size} ${variant}: ${result.frames} frames`);
					if (!result.canvasCheck || !result.canvasCheck.nonBlank || !result.canvasCheck.changed) {
						problems.push(`${size} ${variant}: canvas check failed ${JSON.stringify(result.canvasCheck)}`);
					}
				}
				console.log(`${size} ${gl ? "virgl" : "software"} ${JSON.stringify(result)}`);
			}
			const loadAfter = loadavg();
			run.loadavg = { before: loadBefore, after: loadAfter };
			if (loadBefore[0] > cpus().length / 2 || loadAfter[0] > cpus().length / 2) {
				warnings.push(
					`${size} ${gl ? "virgl" : "software"}: load average 1m ${loadBefore[0].toFixed(2)} -> ${loadAfter[0].toFixed(2)} exceeds half of ${cpus().length} CPUs`,
				);
			}
			console.log(`  guest ${run.guestRenderer} / page ${run.webgl}`);
			report.runs.push(run);
			await guest(page, "pkill kmscube; pkill sleep");
		}
	}
} finally {
	await context?.close().catch(() => undefined);
	for (const server of servers) {
		try {
			process.kill(-server.pid);
		} catch {
			// Already gone.
		}
	}
}

report.problems = problems;
report.warnings = warnings;
await mkdir(outDir, { recursive: true });
const file = join(outDir, `${report.generatedAt.replace(/[:.]/g, "-")}-guest-gl.json`);
await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`wrote ${file}`);
if (problems.length) {
	console.error(problems.join("\n"));
	process.exitCode = 1;
}
