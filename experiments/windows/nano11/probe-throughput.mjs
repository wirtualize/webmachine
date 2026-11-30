#!/usr/bin/env node
/**
 * Measure how fast OVMF/Windows-bootmgr can read a FAT media disk under v64.
 *
 * The media image is attached as hda through the selected machine type
 * (q35/AHCI or i440fx/IDE) with no CD and no target disk. This driver records
 * the wall-clock moments that matter for the throughput comparison:
 *
 *   page     -> v64 running (artifacts loaded, emulator started)
 *   serial   -> "BdsDxe: starting" (the firmware hands control to Boot0001)
 *   canvas   -> first non-TianoCore screen (WinPE/Setup/Recovery background)
 *
 * It polls the serial log and the canvas' mean colour every couple of seconds,
 * writes a PNG when the screen changes, and stops as soon as the guest screen
 * settles on a coloured UI or the timeout expires. It does not install
 * anything; see run-fat.mjs for the install driver.
 *
 * Usage (repo root, one Chromium at a time):
 *   node experiments/windows/nano11/probe-throughput.mjs \
 *     --media /home/agent/.cache/wm-nano11/nano11-stub32.img \
 *     --machine q35 --cpus 2 --mem 2048 --timeout 15 \
 *     --port 4501 --out /home/agent/.cache/wm-nano11/probe-32m-q35
 */

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const flags = parseArgs(process.argv.slice(2));
const OUT = flags.out ?? "/home/agent/.cache/wm-nano11/probe";
mkdirSync(OUT, { recursive: true });
const logLine = (line) => {
	appendFileSync(path.join(OUT, "log.txt"), `${new Date().toISOString()} ${line}\n`);
	console.log(line);
};

function parseArgs(argv) {
	const out = { machine: "q35", cpus: 2, mem: 2048, timeout: 15, interval: 2, port: 0 };
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--media": out.media = next(); break;
			case "--url": out.url = next(); break;
			case "--machine": out.machine = next(); break;
			case "--cpus": out.cpus = Number(next()); break;
			case "--mem": out.mem = Number(next()); break;
			case "--smpjit": out.smpjit = next() === "1"; break;
			case "--timeout": out.timeout = Number(next()); break;
			case "--interval": out.interval = Number(next()); break;
			case "--port": out.port = Number(next()); break;
			case "--out": out.out = next(); break;
			case "--disk": out.disk = Number(next()); break;
			case "--fresh": out.fresh = true; break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	if (!out.media) throw new Error("--media is required");
	return out;
}

async function startServer(port) {
	if (!port) port = await freePort();
	const probe = await fetch(`http://127.0.0.1:${port}/windows.html`, { method: "HEAD" })
		.then(() => true)
		.catch(() => false);
	if (probe) throw new Error(`port ${port} is already serving a page; pass --port with a free port`);
	const child = spawn(
		process.platform === "win32" ? "pnpm.cmd" : "pnpm",
		["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(port), "--strictPort"],
		{
			env: {
				...process.env,
				WM_NANO11_FAT_IMG: flags.media,
				WM_NANO11_BOOT_IMG: flags.media,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	child.stdout.on("data", (chunk) => logLine(`[vite] ${String(chunk).trimEnd()}`));
	child.stderr.on("data", (chunk) => logLine(`[vite:err] ${String(chunk).trimEnd()}`));
	const base = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 120; attempt++) {
		await delay(500);
		try {
			const response = await fetch(`${base}/windows.html`, { method: "HEAD" });
			if (response.ok) return { base, child };
		} catch {
			// still starting
		}
	}
	child.kill("SIGTERM");
	throw new Error(`the dev server did not come up on ${base}`);
}

const { chromium } = await import("playwright").catch(() => import("@playwright/test"));

async function freePort() {
	const { createServer } = await import("node:net");
	return await new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

const started = Date.now();
const server = await startServer(flags.port);
const mediaUrl = flags.url ?? "/nano11-fat.img";
const params = new URLSearchParams({
	iso: "none",
	media: mediaUrl,
	uefi: "1",
	machine: flags.machine,
	cpus: String(flags.cpus),
	smpjit: flags.smpjit && flags.cpus > 1 ? "1" : "0",
	mem: String(flags.mem),
	disk: String(flags.disk ?? 0),
	backend: "idb",
	boot: (flags.disk ?? 0) > 0 ? "hd" : "cd",
});
const url = `${server.base}/windows.html?${params}`;
logLine(`page: ${url}`);

const profile = flags.profile ?? "/home/agent/.cache/wm-nano11/profile-nano11-probe";
const context = await chromium.launchPersistentContext(profile, {
	headless: true,
	viewport: { width: 1280, height: 960 },
	args: ["--disable-dev-shm-usage"],
});
const page = context.pages()[0] ?? await context.newPage();
page.on("console", (message) => {
	if (message.type() === "error") logLine(`[console:error] ${message.text()}`);
});
page.on("pageerror", (error) => logLine(`[pageerror] ${error.message}`));
page.on("crash", () => logLine("[page] CRASH"));

const summary = {
	schema: 1,
	kind: "nano11-throughput-probe",
	startedAt: new Date(started).toISOString(),
	config: {
		media: flags.media,
		mediaBytes: existsSync(flags.media) ? statSync(flags.media).size : null,
		machine: flags.machine,
		cpus: flags.cpus,
		smpJit: Boolean(flags.smpjit),
		memoryMiB: flags.mem,
		url,
	},
	timeline: {},
	checkpoints: [],
};

const t0 = Date.now();
await page.goto(url, { waitUntil: "domcontentloaded" });

const limitMs = flags.timeout * 60_000;
const intervalMs = flags.interval * 1000;
let lastSerial = "";
let lastMean = null;
let bdsSeconds = null;
let runningSeconds = null;
let uiSeconds = null;
let settled = 0;
let lastShot = 0;

while (Date.now() - started < limitMs) {
	const elapsed = Math.round((Date.now() - started) / 1000);
	const checkpoint = await snapshot(page).catch((error) => ({ error: String(error) }));
	checkpoint.seconds = elapsed;
	if (checkpoint.state === "running" && runningSeconds === null) {
		runningSeconds = elapsed;
		summary.timeline.runningAtSeconds = elapsed;
		logLine(`[+${elapsed}s] emulator running`);
	}
	if (checkpoint.serial) {
		const fresh = checkpoint.serial.slice(lastSerial.length);
		if (fresh) {
			for (const line of fresh.split(/\r?\n/)) {
				if (line.trim()) logLine(`[serial +${elapsed}s] ${line.trimEnd()}`);
			}
		}
		lastSerial = checkpoint.serial;
		if (bdsSeconds === null && /BdsDxe:\s*starting/i.test(lastSerial)) {
			bdsSeconds = elapsed;
			summary.timeline.bdsStartingAtSeconds = elapsed;
			logLine(`[+${elapsed}s] MARK BdsDxe: starting Boot0001`);
		}
		if (/EFI Internal Shell|failed to load Boot0001/i.test(lastSerial) && uiSeconds === null) {
			summary.timeline.firmwareFallback = /failed to load Boot0001/i.test(lastSerial)
				? "Boot0001 not found"
				: "UEFI shell";
			logLine(`[+${elapsed}s] MARK firmware fallback: ${summary.timeline.firmwareFallback}`);
			break;
		}
	}
	if (checkpoint.mean) {
		summary.checkpoints.push({
			seconds: elapsed,
			state: checkpoint.state,
			mean: checkpoint.mean,
			lit: checkpoint.lit,
			colours: checkpoint.colours,
			readBytes: checkpoint.internals?.readBytes ?? null,
			instructions: checkpoint.internals?.instructions ?? null,
			jitEnabled: checkpoint.internals?.jitEnabled ?? null,
		});
		if (elapsed % 10 < 3) {
			logLine(`[+${elapsed}s] internals read=${checkpoint.internals?.readBytes} instr=${checkpoint.internals?.instructions} jit=${checkpoint.internals?.jitEnabled} mean=${checkpoint.mean.r},${checkpoint.mean.g},${checkpoint.mean.b}`);
			if (elapsed < 20) {
				logLine(`[keys] machine=${JSON.stringify(checkpoint.internals?.machineKeys)} emulator=${JSON.stringify(checkpoint.internals?.emulatorKeys)}`);
			}
		}
		const { r, g, b } = checkpoint.mean;
		// WinPE/Setup/Recovery all use a saturated blue background; the
		// TianoCore logo is grey on black.
		const blueUi = b > 70 && b - Math.max(r, g) > 25 && (checkpoint.lit ?? 0) > 150;
		if (blueUi && uiSeconds === null) {
			uiSeconds = elapsed;
			summary.timeline.uiAtSeconds = elapsed;
			logLine(`[+${elapsed}s] MARK coloured guest UI r=${r} g=${g} b=${b} lit=${checkpoint.lit} colours=${checkpoint.colours}`);
		}
		if (blueUi) settled++;
		const changed = !lastMean || Math.abs(lastMean.r - r) + Math.abs(lastMean.g - g) + Math.abs(lastMean.b - b) > 12;
		if ((changed || blueUi) && checkpoint.png && Date.now() - lastShot > 4000) {
			lastShot = Date.now();
			const name = `screen-${String(elapsed).padStart(5, "0")}.png`;
			writeFileSync(path.join(OUT, name), checkpoint.png);
			checkpoint.screenshot = name;
		}
		lastMean = checkpoint.mean;
		if (settled >= 2) break;
	}
	if (checkpoint.state === "failed" || checkpoint.state === "no-media") {
		summary.timeline.failed = checkpoint.error;
		logLine(`[+${elapsed}s] machine ${checkpoint.state}: ${checkpoint.error}`);
		break;
	}
	await delay(intervalMs);
}

const final = await snapshot(page).catch(() => null);
summary.finishedAt = new Date().toISOString();
summary.elapsedSeconds = Math.round((Date.now() - started) / 1000);
summary.timeline.recoveryAtSeconds = uiSeconds;
if (bdsSeconds !== null && uiSeconds !== null) {
	summary.timeline.bdsToUiSeconds = uiSeconds - bdsSeconds;
}
summary.final = final ? { state: final.state, serialTail: (final.serial ?? "").slice(-3000) } : null;
if (final?.png) writeFileSync(path.join(OUT, `screen-final.png`), final.png);
writeFileSync(path.join(OUT, "result.json"), JSON.stringify(summary, null, 2) + "\n");
logLine(`done after ${summary.elapsedSeconds}s; evidence in ${OUT}`);

await context.close().catch(() => undefined);
server.child.kill("SIGTERM");
process.exit(0);

async function snapshot(page) {
	const data = await page.evaluate(() => {
		const machine = window.machine ?? null;
		// Runtime introspection only: TypeScript private fields are plain
		// properties in the browser. Count bytes the disk device reported so
		// the caller can separate WIM load from post-load CPU work.
		let readBytes = null;
		let instructions = null;
		let jitEnabled = null;
		try {
			const wrapper = machine?.emulator;
			const v86 = wrapper?.v86 ?? wrapper;
			const cpu = v86?.cpu;
			instructions = cpu?.instruction_counter?.[0] ?? null;
			jitEnabled = cpu?.get_jit_info?.()?.ir?.enabled ?? null;
			const ahci = cpu?.devices?.ahci;
			const devices = ahci?.ports?.map((port) => port.device).filter(Boolean) ?? [];
			const ide = [cpu?.devices?.ide0, cpu?.devices?.ide1, cpu?.devices?.ide].filter(Boolean);
			for (const device of [...devices, ...ide]) {
				if (device && !device.__wmCounted) {
					device.__wmCounted = true;
					device.__wmBytes = 0;
					const original = device.report_read_end;
					if (typeof original === "function") {
						device.report_read_end = function (bytes) {
							this.__wmBytes += bytes || 0;
							return original.call(this, bytes);
						};
					}
				}
			}
			const counted = [...devices, ...ide];
			readBytes = counted.length ? counted.reduce((sum, device) => sum + (device.__wmBytes || 0), 0) : null;
		} catch {
			// Introspection is best-effort; the probe still records the screen.
		}
		const canvas = document.querySelector("#screen_container canvas");
		const serial = document.querySelector("#win-serial");
		const state = machine?.state ?? null;
		let mean = null;
		let lit = null;
		let colours = null;
		let png = null;
		if (canvas && canvas.width > 0 && machine) {
			const context = canvas.getContext("2d");
			const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
			let r = 0, g = 0, b = 0, count = 0;
			const set = new Set();
			let litCount = 0;
			for (let index = 0; index + 2 < pixels.length; index += 4 * 7) {
				r += pixels[index];
				g += pixels[index + 1];
				b += pixels[index + 2];
				count++;
				if (pixels[index] || pixels[index + 1] || pixels[index + 2]) {
					litCount++;
					if (set.size < 5000) set.add((pixels[index] << 16) | (pixels[index + 1] << 8) | pixels[index + 2]);
				}
			}
			mean = { r: Math.round(r / count), g: Math.round(g / count), b: Math.round(b / count) };
			lit = Math.round((litCount / count) * 1000);
			colours = set.size;
			png = machine.screenshot?.() ?? null;
		}
		return {
			state,
			error: machine?.error ?? null,
			serial: serial?.textContent ?? "",
			mean,
			lit,
			colours,
			png,
			internals: {
				readBytes,
				instructions,
				jitEnabled,
				machineKeys: machine ? Object.getOwnPropertyNames(machine).slice(0, 50) : null,
				emulatorKeys: machine?.emulator ? Object.getOwnPropertyNames(machine.emulator).slice(0, 50) : null,
			},
		};
	});
	if (data.png) data.png = Buffer.from(data.png.split(",")[1], "base64");
	return data;
}
