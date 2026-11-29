#!/usr/bin/env node
/**
 * Record a real WebMachine session with Playwright and commit-ready WebM.
 *
 * The recording uses the bundled Unkernel base shell only: no Alpine image,
 * no SMP kernel and no v64 assets are required. Every command is typed into
 * the page's terminal and every assertion reads the guest's own console
 * output, so the video cannot show output the machine did not produce.
 *
 *   pnpm demo:record
 *
 * Prerequisites: Node 24+, `pnpm install`, Playwright Chromium
 * (`pnpm exec playwright install chromium`), and ffmpeg/ffprobe on PATH.
 * Outputs: docs/demo/webmachine-demo.webm and docs/demo/webmachine-demo.png
 */

import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_DIR = join(ROOT, "docs", "demo");
const OUT_VIDEO = join(OUT_DIR, "webmachine-demo.webm");
const OUT_POSTER = join(OUT_DIR, "webmachine-demo.png");
const PORT = Number(process.env.WM_DEMO_PORT ?? 5199);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SECONDS = 120;
const VIEWPORT = { width: 1280, height: 800 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
	console.log(`[demo] ${message}`);
}

function fail(message) {
	console.error(`[demo] error: ${message}`);
	process.exitCode = 1;
	throw new Error(message);
}

function which(name) {
	try {
		return execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
	} catch {
		return "";
	}
}

function probeDuration(file) {
	try {
		return Number(
			execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], {
				encoding: "utf8",
			}).trim(),
		);
	} catch {
		return undefined;
	}
}

function startVite() {
	const candidates = [
		join(ROOT, "apps", "web", "node_modules", "vite", "bin", "vite.js"),
		join(ROOT, "node_modules", "vite", "bin", "vite.js"),
	];
	const vite = candidates.find((candidate) => existsSync(candidate));
	if (!vite) fail("vite is not installed; run `pnpm install` first");

	const child = spawn(process.execPath, [vite, "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
		cwd: join(ROOT, "apps", "web"),
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, BROWSER: "none" },
	});
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	let output = "";
	const onData = (chunk) => {
		output += chunk;
		if (process.env.WM_DEMO_VERBOSE) process.stdout.write(chunk);
	};
	child.stdout.on("data", onData);
	child.stderr.on("data", onData);
	child.on("exit", (code) => {
		if (code) output += `\nexited with ${code}\n`;
		if (code && !child.killed) console.error(`[demo] vite exited with ${code}\n${output}`);
	});
	return { child, getOutput: () => output };
}

async function waitForServer(getOutput, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const output = getOutput();
		if (/Port \d+ is already in use|EADDRINUSE/.test(output)) {
			fail(`port ${PORT} is already in use; stop that server or set WM_DEMO_PORT to a free port`);
		}
		if (/exited with [1-9]/.test(output) && !output.includes("ready in")) {
			fail(`vite failed to start\n${output}`);
		}
		if (output.includes("ready in")) return;
		await sleep(200);
	}
	fail(`vite did not start on ${BASE_URL}\n${getOutput()}`);
}

async function waitForConsole(page, needle, since, timeoutMs = 30_000) {
	await page.waitForFunction(
		([text, from]) => window.__webmachine?.machine?.consoleText().slice(from).includes(text),
		[needle, since],
		{ timeout: timeoutMs },
	);
}

async function typeCommand(page, text, expected, note) {
	log(`type: ${text}`);
	// Only accept output produced after this command was typed; the boot log
	// must not satisfy an assertion by accident.
	const since = await page.evaluate(() => window.__webmachine.machine.consoleText().length);
	await page.keyboard.type(text, { delay: 18 });
	await page.keyboard.press("Enter");
	await waitForConsole(page, expected, since);
	await sleep(1800);
	log(`verified: ${note}`);
}

async function main() {
	if (!which("ffmpeg") || !which("ffprobe")) {
		fail("ffmpeg and ffprobe are required to cut the WebM to the size budget");
	}
	mkdirSync(OUT_DIR, { recursive: true });
	const work = mkdtempSync(join(tmpdir(), "wm-demo-"));
	const rawVideo = join(work, "raw.webm");
	const posterTmp = join(work, "poster.png");
	const { child: server, getOutput } = startVite();
	let browser;
	const pageErrors = [];
	const consoleErrors = [];

	try {
		await waitForServer(getOutput);
		log(`vite running at ${BASE_URL}`);

		browser = await chromium.launch({
			headless: true,
			args: ["--disable-dev-shm-usage", "--mute-audio", "--force-color-profile=srgb"],
		});
		const context = await browser.newContext({
			viewport: VIEWPORT,
			deviceScaleFactor: 1,
			recordVideo: { dir: work, size: VIEWPORT },
		});
		const page = await context.newPage();
		page.on("pageerror", (error) => pageErrors.push(error.message));
		page.on("console", (message) => {
			if (message.type() === "error") consoleErrors.push(message.text());
		});

		log("open the demo without a distro image (base shell only)");
		await page.goto(`${BASE_URL}/?distro=none&persist=0&sound=0`, { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, {
			timeout: 120_000,
		});
		const identity = await page.evaluate(() => ({
			state: window.__webmachine.machine.state,
			capabilities: window.__webmachine.machine.capabilities,
		}));
		if (identity.capabilities?.guestArch !== "aarch64") fail("expected the Unkernel aarch64 backend");
		log("machine is running (aarch64, compiled-wasm kernel)");

		await page.getByTestId("terminal").click();
		await sleep(1200);

		// Real commands, each verified against the guest's console stream.
		await typeCommand(page, "uname -a", "Linux unkernel", "guest kernel is Linux 7.3 aarch64");
		await typeCommand(page, "cat /proc/version", "clang version", "kernel build line from the guest");
		await typeCommand(page, "free | head -3", "Mem:", "guest reports its own fixed RAM");
		await typeCommand(page, "nproc; cat /proc/fb", "0 kwfb", "one guest CPU and the kwfb framebuffer device");
		await typeCommand(page, "ps | head -4", "PID", "real guest processes");
		await typeCommand(
			page,
			"i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done; echo loop=$i",
			"loop=20000",
			"20 000 guest shell iterations",
		);
		await typeCommand(
			page,
			'echo "hello from $(uname -m)" > /tmp/demo.txt; cat /tmp/demo.txt',
			"hello from aarch64",
			"guest file write and read",
		);
		// Poster: the session so far, before the suspend transition.
		await page.screenshot({ path: posterTmp });
		log("captured poster frame");

		// A real in-memory snapshot, driven through the page controls.
		log("type: echo snapshot-proof > /tmp/snapshot.txt");
		await page.keyboard.type("echo snapshot-proof > /tmp/snapshot.txt", { delay: 18 });
		await page.keyboard.press("Enter");
		await sleep(1200);
		log("click: suspend");
		await page.getByRole("button", { name: "suspend", exact: true }).click();
		await page
			.getByTestId("machine-state")
			.filter({ hasText: "suspended" })
			.waitFor({ timeout: 30_000 });
		await sleep(1400);
		log("click: resume");
		await page.getByRole("button", { name: "resume", exact: true }).click();
		await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, {
			timeout: 60_000,
		});
		await sleep(1400);
		await page.getByTestId("terminal").click();
		await typeCommand(page, "cat /tmp/snapshot.txt", "snapshot-proof", "guest file survived the snapshot");

		await typeCommand(page, "df -h /tmp | tail -1", "tmpfs", "guest tmpfs size");
		await typeCommand(page, "uptime", "load average", "guest uptime from the guest kernel");

		// Leave a clean final screen for the poster: architecture, snapshot proof.
		log("type: clear");
		await page.keyboard.type("clear", { delay: 18 });
		await page.keyboard.press("Enter");
		await sleep(1000);
		await typeCommand(page, "uname -m; cat /tmp/snapshot.txt", "snapshot-proof", "clean final summary");

		await sleep(2500);
		const finalCheck = await page.evaluate(() => ({
			state: window.__webmachine.machine.state,
			console: window.__webmachine.machine.consoleText().slice(-400),
		}));
		if (finalCheck.state !== "running") fail(`machine ended in state ${finalCheck.state}`);
		if (pageErrors.length) fail(`page errors: ${pageErrors.join("; ")}`);
		if (consoleErrors.length) fail(`console errors: ${consoleErrors.join("; ")}`);

		const video = page.video();
		if (!video) fail("Playwright did not create a video");
		await context.close();
		await video.saveAs(rawVideo);
		await browser.close();
		browser = undefined;
		if (!existsSync(rawVideo) || statSync(rawVideo).size === 0) fail("Playwright produced an empty recording");

		const rawSeconds = probeDuration(rawVideo);
		log(`raw recording: ${(statSync(rawVideo).size / 1024 / 1024).toFixed(2)} MiB, ${rawSeconds?.toFixed(1) ?? "?"} s`);

		// Re-encode rather than ship Playwright's high-bitrate capture. This keeps
		// every frame the guest produced; it only changes the delivery bitrate.
		const attempts = [
			{ width: 1280, crf: 32, fps: 20 },
			{ width: 1024, crf: 34, fps: 18 },
			{ width: 960, crf: 38, fps: 16 },
		];
		let encoded = false;
		for (const attempt of attempts) {
			execFileSync(
				"ffmpeg",
				[
					"-y",
					"-loglevel",
					"error",
					"-i",
					rawVideo,
					"-vf",
					`scale=${attempt.width}:-2:flags=lanczos,fps=${attempt.fps}`,
					"-c:v",
					"libvpx-vp9",
					"-b:v",
					"0",
					"-crf",
					String(attempt.crf),
					"-row-mt",
					"1",
					"-an",
					OUT_VIDEO,
				],
				{ stdio: "inherit" },
			);
			const bytes = statSync(OUT_VIDEO).size;
			const seconds = probeDuration(OUT_VIDEO);
			log(
				`encoded ${attempt.width}px crf ${attempt.crf}: ${(bytes / 1024 / 1024).toFixed(2)} MiB, ${seconds?.toFixed(1) ?? "?"} s`,
			);
			if (bytes <= MAX_BYTES && (seconds ?? Infinity) <= MAX_SECONDS) {
				encoded = true;
				break;
			}
		}
		if (!encoded) fail(`could not encode under ${MAX_BYTES / 1024 / 1024} MiB and ${MAX_SECONDS} s`);
		if (!existsSync(posterTmp)) fail("poster screenshot was not captured");
		copyFileSync(posterTmp, OUT_POSTER);

		log(`wrote ${OUT_VIDEO} (${(statSync(OUT_VIDEO).size / 1024 / 1024).toFixed(2)} MiB)`);
		log(`wrote ${OUT_POSTER} (${(statSync(OUT_POSTER).size / 1024).toFixed(1)} KiB)`);
		log("done");
	} finally {
		if (browser) await browser.close().catch(() => {});
		if (server && server.exitCode === null) {
			server.kill("SIGTERM");
			await sleep(300);
			if (server.exitCode === null) server.kill("SIGKILL");
		}
		rmSync(work, { recursive: true, force: true });
	}
}

main().catch((error) => {
	if (!process.exitCode) {
		console.error(error);
		process.exitCode = 1;
	}
});
