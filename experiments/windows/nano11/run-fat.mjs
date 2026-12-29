#!/usr/bin/env node
/**
 * Boot the nano11 FAT media disk in headless Chromium and watch the install.
 *
 * The page (/windows.html?media=…&iso=none&uefi=1) fetches the FAT image the
 * builder wrote and v64 attaches it as hda; the target is a 40 GiB IdbDisk on
 * hdb. This driver keeps the browser alive for hours, checkpoints the canvas,
 * serial text and machine stats every interval, and can type into the guest
 * (Shift+F10 + commands) at set times for interactive probes.
 *
 * Usage (from the repo root, one Chromium at a time):
 *   node experiments/windows/nano11/run-fat.mjs \
 *     --media /nano11-fat.img --disk 40960 --diskname nano11-hdb \
 *     --minutes 200 --out /tmp/opencode/nano11-fat-run
 * Flags:
 *   --media URL        media disk URL on the dev server (default /nano11-fat.img)
 *   --no-media         attach no media disk; boot the existing IdbDisk (installed
 *                      Windows phase). Uses --disk/--diskname, not --media.
 *   --backend NAME     disk backend: "idb" (default) or "opfs" (ADR-0012). The
 *                      OPFS disk name is independent of the IdbDisk name.
 *   --faketime ISO     shift the page clock before any page script runs (the
 *                      v64 RTC reads it). Used to test boot signature policy
 *                      against certificate validity dates.
 *   --bios             SeaBIOS instead of OVMF (BIOS bootmgr + winload.exe);
 *                      machine defaults to q35 so ACPI stays on.
 *   --profile DIR      Chromium profile directory (default profile-nano11); the
 *                      IdbDisk lives in the profile's IndexedDB for the port, so
 *                      reuse the same --profile and --port across runs.
 *   --mem MiB          guest RAM (default 2048)
 *   --cpus N           1 or 2 (default 2, with the SMP JIT)
 *   --disk MiB         target IdbDisk size (default 40960); 0 attaches none
 *   --diskname NAME    IdbDisk name (default nano11-hdb)
 *   --minutes N        run length (default 200)
 *   --interval SEC     checkpoint cadence (default 30)
 *   --port PORT        dev server port (default 4199)
 *   --type AT=TEXT     after AT seconds, type TEXT and press Enter (repeatable;
 *                      use \n for a newline inside TEXT)
 *   --no-jit           interpret instead of JIT-compile: much slower, but every
 *                      instruction updates the architectural RIP, so a wedged
 *                      guest can be located by sampling that state
 *   --scancodes AT=C1,C2  after AT seconds, send raw scancodes (repeatable)
 *   --click AT=X,Y[,BTN]  after AT seconds, move the PS/2 mouse to (X, Y) in
 *                      guest pixels and click BTN (left|right|middle)
 *   --keep-media       keep the server-side media image after it is loaded
 *                      (the default deletes it once it is in guest memory)
 *   --fresh            delete the target IdbDisk before booting
 *   --parallel         run every vCPU in its own host thread (v64's parallel mode,
 *                      build/v86-parallel.wasm + vcpu-worker.js staged next to
 *                      v86.wasm). The SDK has no option for it, so the runner
 *                      adds the fields at the V86 constructor. Needs --cpus 2+.
 *   --bare-metal       do not report v64's VMware hypervisor leaf in CPUID
 *                      (patches/v64-cpuid-vmware.patch): with it, Windows uses
 *                      the HPET instead of the TSC as its performance counter
 *   --no-hpet          leave the HPET out of the machine: Windows then clocks every
 *                      CPU from its own local APIC timer instead of one shared
 *                      HPET (needs CPUID ARAT, patches/v64-windows-tsc.patch)
 *   --cdp PORT         expose Chromium's DevTools port on 127.0.0.1 so a second
 *                      process (live-probe.mjs) can inspect the running guest
 *
 * Creating OUT/stop ends the run early through the normal path (final snapshot,
 * disk sync, browser close), which a SIGTERM would skip.
 */

import { spawn } from "node:child_process";
import { mkdirSync, appendFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CHROMIUM_PROFILE = "/home/agent/.cache/wm-nano11/profile-nano11";

const flags = parseArgs(process.argv.slice(2));

const OUT = flags.out ?? "/tmp/opencode/nano11-fat-run";
mkdirSync(OUT, { recursive: true });
const logLine = (line) => {
	appendFileSync(path.join(OUT, "log.txt"), `${new Date().toISOString()} ${line}\n`);
	console.log(line);
};

function parseArgs(argv) {
	const out = {};
	for (let index = 0; index < argv.length; index++) {
		const flag = argv[index];
		const next = () => argv[++index];
		switch (flag) {
			case "--media": out.media = next(); break;
			case "--no-media": out.noMedia = true; break;
			case "--backend": out.backend = next(); break;
			case "--faketime": out.fakeTime = next(); break;
			case "--bios": out.bios = true; break;
			case "--profile": out.profile = next(); break;
			case "--mem": out.mem = Number(next()); break;
			case "--cpus": out.cpus = Number(next()); break;
			case "--disk": out.disk = Number(next()); break;
			case "--diskname": out.diskname = next(); break;
			case "--minutes": out.minutes = Number(next()); break;
			case "--interval": out.interval = Number(next()); break;
			case "--port": out.port = Number(next()); break;
			case "--machine": out.machine = next(); break;
			case "--cpufeatures": out.cpuFeatures = next(); break;
			case "--out": out.out = next(); break;
			case "--type": (out.type ??= []).push(next()); break;
			case "--scancodes": (out.scancodes ??= []).push(next()); break;
			case "--click": (out.clicks ??= []).push(next()); break;
			case "--fresh": out.fresh = true; break;
			case "--keep-media": out.keepMedia = true; break;
			case "--no-smpjit": out.noSmpJit = true; break;
			case "--no-jit": out.noJit = true; break;
			case "--no-reset": out.noReset = true; break;
			case "--parallel": out.parallel = true; break;
			case "--bare-metal": out.bareMetal = true; break;
			case "--no-hpet": out.noHpet = true; break;
			case "--cdp": out.cdp = Number(next()); break;
			default: throw new Error(`unknown flag: ${flag}`);
		}
	}
	return out;
}

async function startServer(port) {
	if (!port) port = await freePort();
	const mediaFile = process.env.WM_NANO11_FAT_IMG ?? "/home/agent/.cache/wm-nano11/nano11-fat.img";
	const bootFile = process.env.WM_NANO11_BOOT_IMG ?? "/home/agent/.cache/wm-nano11/nano11-boot-probe.img";
	const occupied = await fetch(`http://127.0.0.1:${port}/windows.html`, { method: "HEAD" })
		.then(() => true)
		.catch(() => false);
	if (occupied) throw new Error(`port ${port} is already serving a page; pass --port with a free port`);
	const child = spawn(
		process.platform === "win32" ? "pnpm.cmd" : "pnpm",
		["--dir", path.join(ROOT, "apps/web"), "exec", "vite", "--port", String(port), "--strictPort"],
		{ env: { ...process.env, WM_NANO11_FAT_IMG: mediaFile, WM_NANO11_BOOT_IMG: bootFile }, stdio: ["ignore", "pipe", "pipe"] },
	);
	child.stdout.on("data", (chunk) => logLine(`[vite] ${String(chunk).trimEnd()}`));
	child.stderr.on("data", (chunk) => logLine(`[vite:err] ${String(chunk).trimEnd()}`));
	const base = `http://127.0.0.1:${port}`;
	for (let attempt = 0; attempt < 90; attempt++) {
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
const server = await startServer(flags.port ?? 0);

const params = new URLSearchParams({
	iso: "none",
	machine: flags.machine ?? "q35",
	cpus: String(flags.cpus ?? 2),
	smpjit: flags.noSmpJit || (flags.cpus ?? 2) < 2 ? "0" : "1",
	jit: flags.noJit ? "0" : "1",
	mem: String(flags.mem ?? 2048),
	disk: String(flags.disk ?? 40960),
	diskname: flags.diskname ?? "nano11-hdb",
	backend: flags.backend ?? "idb",
	boot: "hd",
});
if (!flags.bios) params.set("uefi", "1");
if (!flags.noMedia) params.set("media", flags.media ?? "/nano11-fat.img");
if (flags.cpuFeatures) params.set("cpufeatures", flags.cpuFeatures);
const url = `${server.base}/windows.html?${params}`;
logLine(`page: ${url}`);

const context = await chromium.launchPersistentContext(flags.profile ?? CHROMIUM_PROFILE, {
	headless: true,
	viewport: { width: 1440, height: 1000 },
	args: ["--disable-dev-shm-usage", "--no-sandbox-arg-needed", "--disable-gpu",
		...(flags.cdp ? [`--remote-debugging-port=${flags.cdp}`] : [])],
});
const page = context.pages()[0] ?? await context.newPage();
// The dev server reloads the page when a source file changes, which power-cycles
// the guest: an edit in packages/ ended a 25H2 boot this way (2026-12-23). The
// page gets a socket that never delivers Vite's update messages.
await page.routeWebSocket((url) => url.port === new URL(server.base).port, () => undefined);

// Binary UART capture (v64's WM-SERIAL-CAPTURE hook): kernel debugger packets
// are binary and the serial textarea would mangle them as UTF-8. The reset
// probe runs inside v64's reset-port handler: it records the guest state and
// the VGA text buffer at the moment the guest asks for a reboot, which is
// where a Windows bugcheck ends up (the screen is blank by then).
await context.addInitScript((suppressReset) => {
	window.__wmSerialCapture = [];
	window.__wmSuppressReset = suppressReset;
	window.wm_reset_probe = (cpu) => {
		try {
			const d = cpu.get_diagnostics();
			const regs = Array.from(cpu.reg32 ?? []).slice(0, 16).map((x) => (x >>> 0).toString(16));
			const text = [];
			const mem = cpu.mem8;
			if (mem && mem.length > 0xb8000 + 80 * 25 * 2) {
				for (let row = 0; row < 25; row++) {
					let line = "";
					for (let col = 0; col < 80; col++) {
						const ch = mem[0xb8000 + (row * 80 + col) * 2];
						line += ch >= 32 && ch < 127 ? String.fromCharCode(ch) : " ";
					}
					text.push(line.replace(/\s+$/, ""));
				}
			}
			console.error("[wm] reset-probe " + JSON.stringify({ cpu: d.cpu, regs, text }));
		} catch (error) {
			console.error("[wm] reset-probe failed: " + error);
		}
	};
}, Boolean(flags.noReset));

if (flags.parallel || flags.bareMetal || flags.noHpet) {
	await context.addInitScript(({ parallel, bareMetal, noHpet }) => {
		let wrapped;
		Object.defineProperty(window, "V86", {
			configurable: true,
			get: () => wrapped,
			set(constructor) {
				wrapped = new Proxy(constructor, {
					construct: (target, [options]) => new target({
						...options,
						...(bareMetal ? { cpuid_vmware: false } : {}),
						...(noHpet ? { hpet: false } : {}),
						...(parallel ? {
							parallel: true,
							parallel_wasm_path: "/v64/build/v86-parallel.wasm",
							vcpu_worker_url: new URL("/v64/build/vcpu-worker.js", location.href).href,
						} : {}),
					}),
				});
			},
		});
	}, { parallel: Boolean(flags.parallel), bareMetal: Boolean(flags.bareMetal), noHpet: Boolean(flags.noHpet) });
}

if (flags.fakeTime) {
	const at = Date.parse(flags.fakeTime);
	if (!Number.isFinite(at)) throw new Error(`--faketime needs an ISO timestamp, got ${flags.fakeTime}`);
	const offset = at - Date.now();
	logLine(`[faketime] page clock offset ${Math.round(offset / 86400000)} days (${flags.fakeTime})`);
	await context.addInitScript((shift) => {
		const RealDate = Date;
		const realNow = RealDate.now.bind(RealDate);
		class ShiftedDate extends RealDate {
			constructor(...args) {
				if (args.length === 0) super(realNow() + shift);
				else super(...args);
			}
			static now() {
				return realNow() + shift;
			}
		}
		globalThis.Date = ShiftedDate;
	}, offset);
}

// The page's navigator.storage.persist() is denied on a plain loopback HTTP
// origin; the CDP durableStorage grant makes persisted() true and keeps the
// 40 GiB IdbDisk from being evicted during a multi-hour apply.
const cdp = await context.newCDPSession(page);
const grantStorage = async () => {
	try {
		await cdp.send("Browser.grantPermissions", {
			origin: server.base,
			permissions: ["durableStorage"],
		});
	} catch (error) {
		logLine(`[storage] grant failed: ${error.message}`);
	}
};
await grantStorage();
const storageTimer = setInterval(() => void grantStorage(), 30_000);
storageTimer.unref?.();
page.on("console", (message) => {
	if (message.type() === "error" || message.type() === "warning") {
		logLine(`[console:${message.type()}] ${message.text()}`);
	}
});
page.on("pageerror", (error) => logLine(`[pageerror] ${error.message}`));
page.on("crash", () => logLine("[page] CRASH"));

if (flags.fresh) {
	await page.goto(`${server.base}/windows.html?disk=0&iso=none`, { waitUntil: "domcontentloaded" });
	await page.evaluate(async (name) => {
		if (typeof window.deleteIdbDisk === "function") {
			await window.deleteIdbDisk(name);
		}
	}, flags.diskname ?? "nano11-hdb");
	logLine(`[fresh] deleted the ${flags.diskname ?? "nano11-hdb"} IdbDisk if it existed`);
}

const mediaPath = process.env.WM_NANO11_FAT_IMG ?? "/home/agent/.cache/wm-nano11/nano11-fat.img";
const summary = {
	schema: 1,
	kind: flags.noMedia ? "nano11-installed-boot" : "nano11-fat-install",
	startedAt: new Date(started).toISOString(),
	url,
	media: flags.noMedia
		? { url: null, path: null, bytes: null, deletedAfterLoad: false }
		: {
				url: flags.media ?? "/nano11-fat.img",
				path: existsSync(mediaPath) ? mediaPath : null,
				bytes: existsSync(mediaPath) ? statSync(mediaPath).size : null,
			},
	configuration: {
		machine: flags.machine ?? "q35",
		cpus: flags.cpus ?? 2,
		smpJit: !flags.noSmpJit && (flags.cpus ?? 2) > 1,
		parallel: Boolean(flags.parallel),
		bareMetal: Boolean(flags.bareMetal),
		hpet: !flags.noHpet,
		memoryMiB: flags.mem ?? 2048,
		diskMiB: flags.disk ?? 40960,
		diskName: flags.diskname ?? "nano11-hdb",
	},
	checkpoints: [],
};

await page.goto(url, { waitUntil: "domcontentloaded" });

// Once the media image is in guest memory the server-side file is no longer
// needed. A 2.4 GB image plus an 8–9 GB install would otherwise leave the host
// under its reserve; the bytes are hashed before deletion for the evidence.
let mediaDeleted = false;
const mediaPathForDelete = mediaPath;
if (!flags.noMedia && flags.keepMedia !== true) {
	for (let attempt = 0; attempt < 240; attempt++) {
		await delay(500);
		const state = await page.evaluate(() => {
			const pill = document.querySelector("#win-state");
			return (
				window.machine?.state ??
				pill?.dataset.state ??
				window.windowsLab?.machine?.state ??
				null
			);
		}).catch(() => null);
		if (state === "booting" || state === "running") {
			const { createHash } = await import("node:crypto");
			const { createReadStream, unlinkSync } = await import("node:fs");
			try {
				const digest = await new Promise((resolve, reject) => {
					const hash = createHash("sha256");
					createReadStream(mediaPathForDelete, { highWaterMark: 8 * 1024 * 1024 })
						.on("data", (chunk) => hash.update(chunk))
						.on("error", reject)
						.on("end", () => resolve(hash.digest("hex")));
				});
				summary.media.sha256 = digest;
				unlinkSync(mediaPathForDelete);
				mediaDeleted = true;
				logLine(`[media] in guest memory; deleted ${mediaPathForDelete} (sha256 ${digest.slice(0, 16)}…) to keep disk headroom`);
			} catch (error) {
				logLine(`[media] could not hash/delete ${mediaPathForDelete}: ${error.message}`);
			}
			break;
		}
		if (state === "failed" || state === "stopped") break;
	}
}
summary.media.deletedAfterLoad = mediaDeleted;

const types = (flags.type ?? []).map((entry) => {
	const [at, text] = splitFirst(entry, "=");
	return { at: Number(at) * 1000, text: text.replaceAll("\\n", "\n") };
});
const scancodes = (flags.scancodes ?? []).map((entry) => {
	const [at, codes] = splitFirst(entry, "=");
	return { at: Number(at) * 1000, codes: codes.split(",").map(Number) };
});
let lastResetCount = 0;
let probeLogged = false;
let watchLogged = false;
let lastHpetKey = null;
let lastFrame = null;
const clicks = (flags.clicks ?? []).map((entry) => {
	const [at, spec] = splitFirst(entry, "=");
	const [x, y, button] = spec.split(",");
	return { at: Number(at) * 1000, click: { x: Number(x), y: Number(y), button: button || "left" } };
});
const actions = [...types, ...scancodes, ...clicks].sort((a, b) => a.at - b.at);
let actionIndex = 0;

function splitFirst(value, separator) {
	const at = value.indexOf(separator);
	return [value.slice(0, at), value.slice(at + separator.length)];
}

const limitMs = (flags.minutes ?? 200) * 60_000;
const intervalMs = (flags.interval ?? 30) * 1000;

while (Date.now() - started < limitMs) {
	const elapsed = Math.round((Date.now() - started) / 1000);
	while (actionIndex < actions.length && Date.now() - started >= actions[actionIndex].at) {
		const action = actions[actionIndex++];
		try {
			if (action.text !== undefined) {
				logLine(`[action +${elapsed}s] typing ${JSON.stringify(action.text)}`);
				await page.evaluate((text) => {
					window.typeText?.(text.split("\n")[0] ?? "");
					window.sendKeys?.([28]);
				}, action.text);
			} else if (action.click) {
				const { x, y, button } = action.click;
				logLine(`[action +${elapsed}s] click ${button} at ${x},${y}`);
				await page.evaluate(({ x, y, button }) => window.sendMouse?.(x, y, button), { x, y, button });
			} else {
				logLine(`[action +${elapsed}s] scancodes ${action.codes.join(",")}`);
				await page.evaluate((codes) => window.sendKeys?.(codes), action.codes);
			}
		} catch (error) {
			logLine(`[action] failed: ${error.message}`);
		}
	}

	const checkpoint = await snapshot(page, elapsed);
	summary.checkpoints.push(checkpoint);
	// HPET state over time (physical 0xFED00000, WM-READ-PHYS32): shows when
	// timer 0 is armed and whether the comparator interrupt status ever sets.
	const hpetRaw = await page.evaluate(readHpetRaw).catch(() => null);
	if (hpetRaw) {
		const key = [hpetRaw.genConf, hpetRaw.gintrSta, hpetRaw.t0Conf, hpetRaw.t0Comparator,
			hpetRaw.t0Fsb, hpetRaw.t1Conf, hpetRaw.t2Conf].join("|");
		if (key !== lastHpetKey) {
			lastHpetKey = key;
			summary.hpetStates ??= [];
			summary.hpetStates.push({ seconds: elapsed, ...hpetRaw });
			logLine(`[+${elapsed}s] HPET ${JSON.stringify(hpetRaw)}`);
		}
	}
	if (!probeLogged) {
		const probe = await page.evaluate(probeKernel).catch(() => null);
		if (probe) {
			probeLogged = true;
			logProbe(probe);
		}
	}
	if (!watchLogged) {
		const watch = await page.evaluate(watchKernel).catch(() => null);
		const kernelHits = watch?.hits?.filter((hit) => BigInt(hit.rip) >= 0xffff800000000000n) ?? [];
		if (kernelHits.length) {
			watchLogged = true;
			writeFileSync(path.join(OUT, "watch.json"), JSON.stringify(watch, null, 2) + "\n");
			logLine(`WM-WATCH-RIP: ${watch.count} hit(s), ${kernelHits.length} kernel`);
			for (const hit of kernelHits.slice(0, 64)) logLine(`watch ${JSON.stringify(hit)}`);
		}
	}
	if (checkpoint.lastReset && checkpoint.lastReset.count !== lastResetCount) {
		lastResetCount = checkpoint.lastReset.count;
		const reset = checkpoint.lastReset;
		logLine(`[reset +${elapsed}s] reason=${reset.reason} rip=${reset.rip} cs=${reset.cs} cpl=${reset.cpl} cr3=${reset.cr3} mode=${reset.mode} count=${reset.count}`);
		for (const fault of reset.x64_faults ?? []) {
			logLine(`[reset +${elapsed}s]   fault vec=${fault.vector} error=${fault.error} rip=${fault.rip} cs=${fault.cs} rsp=${fault.rsp} address=${fault.address}`);
		}
	}
	// Write after every checkpoint so an operator stop or a crash keeps the run.
	writeFileSync(path.join(OUT, "result.json"), JSON.stringify(summary, null, 2) + "\n");
	if (checkpoint.canvasLit !== null && checkpoint.screenshot) {
		logLine(
			`[+${elapsed}s] state=${checkpoint.state} canvas=${checkpoint.canvasWidth}x${checkpoint.canvasHeight} lit=${checkpoint.canvasLit} colours=${checkpoint.canvasColours} serial=${checkpoint.serialBytes}B instr=${checkpoint.instructions} eip=${checkpoint.cpu ? checkpoint.cpu.eip : null} cs=${checkpoint.cpu ? checkpoint.cpu.csBase : null}`,
		);
	}
	if (checkpoint.state === "failed") {
		logLine(`[+${elapsed}s] machine failed: ${checkpoint.error}`);
		break;
	}
	if (existsSync(path.join(OUT, "stop"))) {
		logLine(`[+${elapsed}s] stop file found`);
		break;
	}
	await delay(intervalMs);
}

const elapsed = Math.round((Date.now() - started) / 1000);
summary.finishedAt = new Date().toISOString();
summary.elapsedSeconds = elapsed;
summary.final = await snapshot(page, elapsed).catch(() => null);
writeFileSync(path.join(OUT, "result.json"), JSON.stringify(summary, null, 2) + "\n");
/**
 * Kernel probe, executed *in the page* (Playwright serialises the function):
 * once the interpreter RIP ring matches the HAL spin loop, derive the KASLR
 * base and read KiBugCheckData plus the HAL object the failing step dispatches
 * to. Cached in window.__wmProbeResult so later calls are free.
 */
function probeKernel() {
	if (window.__wmProbeResult) return window.__wmProbeResult;
	const machine = window.machine ?? null;
	const wrapper = machine?.emulator;
	const v86 = wrapper?.v86 ?? wrapper;
	const exports = v86?.cpu?.wm?.exports;
	if (!exports || typeof exports.wm_long_rip_get !== "function") return null;
	const count = exports.wm_long_rip_count();
	const rips = [];
	for (let i = 0; i < Math.min(count, 2048); i++) {
		const lo = exports.wm_long_rip_get(i, false) >>> 0;
		const hi = exports.wm_long_rip_get(i, true) >>> 0;
		rips.push((BigInt(hi) << 32n | BigInt(lo)).toString(16).padStart(16, "0"));
	}
	// The ring's unique addresses are kernel base + these five instruction
	// offsets (ntoskrnl RVA 0x5420dc..0x5420f8). Pick the base that maps every
	// sampled RIP into the set; anything else means the guest has not wedged yet.
	const offsets = [0x5420dcn, 0x5420e2n, 0x5420e7n, 0x5420f2n, 0x5420f8n];
	const numbers = [...new Set(rips)].map((rip) => BigInt("0x" + rip));
	let base = null;
	let best = 0;
	for (const rip of numbers) {
		for (const offset of offsets) {
			const candidate = rip - offset;
			if ((candidate & 0xfffn) !== 0n) continue;
			const hits = numbers.filter((other) => offsets.some((o) => other - candidate === o)).length;
			if (hits > best) {
				best = hits;
				base = candidate;
			}
		}
	}
	if (base === null || best < 4) return null;
	if (typeof exports.wm_read_virt !== "function") return null;
	const readBytes = (at, length) => {
		const out = [];
		for (let offset = 0; offset < length; offset += 64) {
			const pointer = exports.wm_read_virt(at + BigInt(offset));
			if (!pointer) return null;
			const chunk = new Uint8Array(v86.cpu.wasm_memory.buffer, pointer, Math.min(64, length - offset));
			out.push(...chunk);
		}
		return out;
	};
	const readU64 = (at) => {
		const bytes = readBytes(at, 8);
		if (!bytes) return null;
		let value = 0n;
		for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
		return value;
	};
	const readU16 = (at) => {
		const bytes = readBytes(at, 2);
		return bytes ? bytes[0] | (bytes[1] << 8) : null;
	};
	const hex = (bytes) => (bytes ? bytes.map((b) => b.toString(16).padStart(2, "0")).join("") : null);
	const probes = [];
	for (const [name, offset] of [
		["pe", 0x0n],
		["loop-code", 0x5420dcn],
		["kibug", 0xf45f20n],
		["power-request", 0xfc1608n],
		["hal-object-global", 0xfc2a60n],
		["hal-phase", 0xe0ff28n],
	]) {
		const pointer = exports.wm_read_virt(base + offset);
		const phys = exports.wm_last_virt_phys ? exports.wm_last_virt_phys() >>> 0 : null;
		const bytes = pointer
			? hex(Array.from(new Uint8Array(v86.cpu.wasm_memory.buffer, pointer, 16)))
			: null;
		probes.push({ name, addr: "0x" + (base + offset).toString(16), phys: phys === null ? null : "0x" + phys.toString(16), bytes });
	}
	const kibugPointer = exports.wm_read_virt(base + 0xf45f20n);
	const words = kibugPointer
		? Array.from(new BigUint64Array(v86.cpu.wasm_memory.buffer, kibugPointer, 5))
		: [];
	// Walk the HAL object list at RVA 0xfc2a80 (LIST_ENTRY Flink at +0x0):
	// the failing step searches it for a matching entry.
	const listHead = base + 0xfc2a80n;
	const readU32 = (at) => {
		const bytes = readBytes(at, 4);
		return bytes ? bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24) : null;
	};
	const listEntries = [];
	let node = readU64(listHead);
	for (let index = 0; index < 32 && node && node >= 0xffff800000000000n && node !== listHead; index++) {
		listEntries.push({
			node: "0x" + node.toString(16),
			stateB8: readU32(node + 0xb8n),
			flagsE0: readU32(node + 0xe0n),
			idE4: readU32(node + 0xe4n),
			array48: (() => {
				const value = readU64(node + 0x48n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
			callback68: (() => {
				const value = readU64(node + 0x68n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
			field70: (() => {
				const value = readU64(node + 0x70n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
			dispatchA8: (() => {
				const value = readU64(node + 0xa8n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
		});
		node = readU64(node);
	}
	// The descriptor creator (RVA 0x55d78c) refuses while this gate is 0, and
	// every insert increments the count at RVA 0xfc2a9c.
	const readU8 = (at) => {
		const bytes = readBytes(at, 1);
		return bytes ? bytes[0] : null;
	};
	const timerGate = readU8(base + 0xe0a598n);
	const listCount = readU32(base + 0xfc2a9cn);
	const hpetBase = readU64(base + 0xf8e530n);
	const hpetMapping = readU64(base + 0xf8e528n);
	const fc2a68 = readU64(base + 0xfc2a68n);
	// The failing HAL step dispatches to the object at RVA 0xfc2a60; dump it and
	// resolve DEVICE_OBJECT/DRIVER_OBJECT.DriverName when it looks like one.
	const object = readU64(base + 0xfc2a60n);
	let deviceInfo = null;
	if (object && object >= 0xffff800000000000n) {
		const driver = readU64(object + 0x8n);
		let driverName = null;
		if (driver && driver >= 0xffff800000000000n) {
			const length = readU16(driver + 0x38n);
			const buffer = readU64(driver + 0x40n);
			if (length && length < 512 && buffer) {
				const bytes = readBytes(buffer, length);
				if (bytes) {
					const codes = [];
					for (let i = 0; i + 1 < bytes.length; i += 2) codes.push(bytes[i] | (bytes[i + 1] << 8));
					driverName = String.fromCharCode(...codes);
				}
			}
		}
		deviceInfo = {
			pointer: "0x" + object.toString(16),
			head: hex(readBytes(object, 0x80)),
			driverObject: driver === null ? null : "0x" + driver.toString(16),
			driverName,
			callback68: (() => {
				const value = readU64(object + 0x68n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
			flagsE0: (() => {
				const bytes = readBytes(object + 0xe0n, 4);
				return bytes ? "0x" + (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)).toString(16) : null;
			})(),
			array48: (() => {
				const value = readU64(object + 0x48n);
				return value === null ? null : "0x" + value.toString(16);
			})(),
		};
	}
	// HPET MMIO at the HAL's mapping (2026-12-04): GCAP_ID, GENERAL_CONFIG,
	// interrupt status, the main counter and timer 0/1/2 configuration,
	// comparator and FSB route. This distinguishes "comparator not armed" from
	// "armed but the interrupt was not delivered".
	const hpet32 = (off) => {
		if(hpetMapping === null) return null;
		const value = readU32(hpetMapping + BigInt(off));
		return value === null ? null : "0x" + (value >>> 0).toString(16);
	};
	const hpet64 = (off) => {
		const low = hpet32(off);
		const high = hpet32(off + 4);
		return low === null || high === null ? null : high.replace(/^0x/, "") + low.replace(/^0x/, "").padStart(8, "0");
	};
	const hpet = hpetMapping === null ? null : {
		gcapId: hpet32(0x000),
		genConf: hpet32(0x010),
		gintrSta: hpet32(0x020),
		mainCounter: hpet64(0x0f0),
		t0Conf: hpet64(0x100),
		t0Comparator: hpet64(0x108),
		t0FsbRoute: hpet64(0x110),
		t1Conf: hpet64(0x120),
		t1Comparator: hpet64(0x128),
		t2Conf: hpet64(0x140),
		t2Comparator: hpet64(0x148),
	};
	// I/O APIC redirection entries (0xFEC00000 selector, 0xFEC00010 window):
	// which pins are unmasked, their vectors, delivery mode and trigger mode.
	// This shows whether the HPET timer's line was routed at all.
	let ioapic = null;
	if (typeof exports.wm_write_phys32 === "function" && typeof exports.wm_read_phys32 === "function") {
		const ioapicReg = (reg) => {
			exports.wm_write_phys32(0xfec00000, 0, reg);
			return exports.wm_read_phys32(0xfec00010, 0) >>> 0;
		};
		const unmasked = [];
		for (let pin = 0; pin < 24; pin++) {
			const low = ioapicReg(0x10 + 2 * pin);
			const high = ioapicReg(0x11 + 2 * pin);
			if ((low & 0x10000) === 0) {
				unmasked.push({
					pin,
					vector: "0x" + (low & 0xff).toString(16),
					delivery: (low >> 8) & 7,
					level: !!(low & 0x8000),
					polarity: (low >> 13) & 1,
					destination: high >>> 24,
				});
			}
		}
		ioapic = { id: ioapicReg(0), version: ioapicReg(1), unmasked };
	}
	// The timer object HalpTimerInitializeClock actually requests (the primary
	// device [0xfc2a50]) and the id-3 HPET entry it was derived from.
	const timerPtr = readU64(base + 0xfc2a50n);
	const timerField = (pointer, off) => {
		const value = readU32(pointer + BigInt(off));
		return value === null ? null : "0x" + (value >>> 0).toString(16);
	};
	const timerTable = (pointer) => [0x68, 0x70, 0x78, 0x80, 0x88, 0x90, 0x98, 0xa0, 0xa8].map((off) => {
		const value = readU64(pointer + BigInt(off));
		return value === null ? null : "0x" + value.toString(16);
	});
	const timerObject = timerPtr && timerPtr >= 0xffff800000000000n ? {
		pointer: "0x" + timerPtr.toString(16),
		request40: timerField(timerPtr, 0x40),
		stateB8: timerField(timerPtr, 0xb8),
		flagsE0: timerField(timerPtr, 0xe0),
		idE4: timerField(timerPtr, 0xe4),
		frequencyC0: (() => {
			const value = readU64(timerPtr + 0xc0n);
			return value === null ? null : "0x" + value.toString(16);
		})(),
		table: timerTable(timerPtr),
		array120: (() => {
			const value = readU64(timerPtr + 0x120n);
			return value === null ? null : "0x" + value.toString(16);
		})(),
	} : null;
	let hpetEntry = null;
	for(const entry of listEntries)
	{
		if(entry.idE4 === 3 && entry.flagsE0 === 0x170)
		{
			const pointer = BigInt(entry.node);
			hpetEntry = {
				node: entry.node,
				request40: timerField(pointer, 0x40),
				stateB8: entry.stateB8,
				flagsE0: entry.flagsE0,
				table: timerTable(pointer),
			};
			break;
		}
	}
	const result = {
		count,
		base: "0x" + base.toString(16),
		rips,
		probes,
		kibugcheck: Array.from(words).map((v) => "0x" + v.toString(16)),
		deviceInfo,
		listEntries,
		timerGate,
		listCount,
		hpet,
		ioapic,
		timerObject,
		hpetEntry,
		hpetBase: hpetBase === null ? null : "0x" + hpetBase.toString(16),
		hpetMapping: hpetMapping === null ? null : "0x" + hpetMapping.toString(16),
		fc2a68: fc2a68 === null ? null : "0x" + fc2a68.toString(16),
	};
	window.__wmProbeResult = result;
	return result;
}

/**
 * HPET state through a physical read (WM-READ-PHYS32), so it works before the
 * HAL's virtual mapping (and its KASLR base) is known. Runs in the page.
 */
function readHpetRaw() {
	const machine = window.machine ?? null;
	const wrapper = machine?.emulator;
	const v86 = wrapper?.v86 ?? wrapper;
	const exports = v86?.cpu?.wm?.exports;
	if (!exports || typeof exports.wm_read_phys32 !== "function") return null;
	const base = 0xfed00000;
	const read = (off) => exports.wm_read_phys32((base + off) >>> 0, 0) >>> 0;
	const read64 = (off) => {
		const low = BigInt(read(off));
		const high = BigInt(read(off + 4));
		return ((high << 32n) | low).toString(16).padStart(16, "0");
	};
	const hex32 = (value) => "0x" + value.toString(16);
	return {
		genConf: hex32(read(0x10)),
		gintrSta: hex32(read(0x20)),
		mainCounter: read64(0xf0),
		t0Conf: read64(0x100),
		t0Comparator: read64(0x108),
		t0Fsb: read64(0x110),
		t1Conf: read64(0x120),
		t1Comparator: read64(0x128),
		t2Conf: read64(0x140),
		t2Comparator: read64(0x148),
	};
}

/**
 * WM-WATCH-RIP: the guest state at ntoskrnl RVA 0x537eab/0x537eb0 (the indirect
 * HAL call that bugchecks 0x5C and the instruction after it), matched on the
 * low 16 RIP bits. Runs in the page.
 */
function watchKernel() {
	const machine = window.machine ?? null;
	const wrapper = machine?.emulator;
	const v86 = wrapper?.v86 ?? wrapper;
	const exports = v86?.cpu?.wm?.exports;
	if (!exports || typeof exports.wm_watch_get !== "function") return null;
	const count = exports.wm_watch_count();
	if (!count) return null;
	const read = (index, field) => {
		const lo = exports.wm_watch_get(index, field, false) >>> 0;
		const hi = exports.wm_watch_get(index, field, true) >>> 0;
		return "0x" + ((BigInt(hi) << 32n) | BigInt(lo)).toString(16);
	};
	const fields = ["rip", "rax", "rbx", "rcx", "rdx", "r8", "r9", "rsp", "extra"];
	const hits = [];
	for (let index = 0; index < count; index++) {
		const hit = {};
		for (let field = 0; field < fields.length; field++) hit[fields[field]] = read(index, field);
		hits.push(hit);
	}
	return { count, hits };
}

function logProbe(result) {
	const unique = [...new Set(result.rips)];
	logLine(`long-mode RIP ring: ${result.count} samples, ${unique.length} unique (newest: ${result.rips[0]})`);
	logLine(`kernel base=${result.base} KiBugCheckData [${result.kibugcheck.join(", ")}]`);
	logLine(`HAL object ${JSON.stringify(result.deviceInfo)}`);
	logLine(`HAL list (count ${result.listCount}, timerGate ${result.timerGate}, hpet base ${result.hpetBase}, mapping ${result.hpetMapping}, fc2a68 ${result.fc2a68}) ${JSON.stringify(result.listEntries)}`);
	logLine(`HPET MMIO ${JSON.stringify(result.hpet)}`);
	logLine(`IOAPIC ${JSON.stringify(result.ioapic)}`);
	logLine(`timer object [0xfc2a50] ${JSON.stringify(result.timerObject)}`);
	logLine(`HPET id-3 entry ${JSON.stringify(result.hpetEntry)}`);
	for (const probe of result.probes) {
		logLine(`probe ${probe.name} ${probe.addr} phys=${probe.phys} ${probe.bytes}`);
	}
}

// Final probe (the per-checkpoint call usually already ran it).
const finalProbe = await page.evaluate(probeKernel).catch(() => null);
if (finalProbe && !probeLogged) {
	probeLogged = true;
	logProbe(finalProbe);
}
if (finalProbe) {
	writeFileSync(path.join(OUT, "rips.txt"), [...new Set(finalProbe.rips)].join("\n") + "\n");
	writeFileSync(path.join(OUT, "kibugcheck.json"), JSON.stringify(finalProbe, null, 2) + "\n");
}

// Final WM-WATCH-RIP dump (2026-12-04): the ring holds the most recent hits,
// so the first checkpoint's watch.json can predate the HAL registry/creator
// events. Dump the whole ring at the end (the kernel-mode filter keeps it
// small) and summarise it in the log.
const finalWatch = await page.evaluate(watchKernel).catch(() => null);
if (finalWatch) {
	writeFileSync(path.join(OUT, "watch-final.json"), JSON.stringify(finalWatch, null, 2) + "\n");
	logLine(`WM-WATCH-RIP final: ${finalWatch.count} hit(s)`);
	for (const hit of finalWatch.hits.slice(0, 512)) logLine(`watch-final ${JSON.stringify(hit)}`);
}

// Guest stack at the final state (WM-CAPTURE-STACK): the return-address chain
// identifies the function that wedged the machine.
const stackHex = await page
	.evaluate(() => {
		const machine = window.machine ?? null;
		const wrapper = machine?.emulator;
		const v86 = wrapper?.v86 ?? wrapper;
		const exports = v86?.cpu?.wm?.exports;
		if (!exports || typeof exports.wm_capture_stack !== "function") return null;
		const pointer = exports.wm_capture_stack();
		if (!pointer) return null;
		const bytes = new Uint8Array(v86.cpu.wasm_memory.buffer, pointer, 4096);
		return Array.from(bytes)
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
	})
	.catch(() => null);
if (stackHex) writeFileSync(path.join(OUT, "stack.hex"), stackHex + "\n");

// Raw guest UART bytes (kernel debugger packets) for offline decoding.
const serialHex = await page
	.evaluate(() => (window.__wmSerialCapture ?? []).map((b) => b.toString(16).padStart(2, "0")).join(""))
	.catch(() => "");
if (serialHex) {
	writeFileSync(path.join(OUT, "serial.hex"), serialHex + "\n");
	logLine(`serial capture: ${serialHex.length / 2} bytes in ${OUT}/serial.hex`);
}
logLine(`done after ${elapsed}s; evidence in ${OUT}`);

await context.close().catch(() => undefined);
server.child.kill("SIGTERM");
process.exit(0);

async function snapshot(page, elapsed) {
	const checkpoint = { seconds: elapsed };
	try {
		const diagnostics = await page.evaluate(() => {
			const machine = window.machine ?? null;
			const canvas = document.querySelector("#screen_container canvas");
			const serial = document.querySelector("#win-serial");
			const state = machine?.state ?? null;
			const stats = machine ? machine.stats() : null;
			let instructions = null;
			let cpu = null;
			let lastReset = null;
			let diag = null;
			try {
				const wrapper = machine?.emulator;
				const v86 = wrapper?.v86 ?? wrapper;
				try {
					const d = v86.cpu.get_diagnostics();
					diag = {
						cpu: d.cpu,
						core: d.cores?.[d.active_core ?? 0] ?? null,
						apic: d.apic,
						pic: d.pic,
						acpi: d.acpi,
					};
				} catch {
					diag = null;
				}
				instructions = v86?.cpu?.instruction_counter?.[0] ?? null;
				const state = v86?.cpu;
				if (state) {
					cpu = {
						eip: state.instruction_pointer?.[0] ?? null,
						csBase: state.segment_offsets?.[1] ?? null,
						prevEip: state.previous_ip?.[0] ?? null,
					};
					// v64 records the reason, RIP, CS/CPL/CR3/CR2 and the last
					// six architectural faults of the most recent guest reset.
					lastReset = state.last_reset ?? null;
				}
			} catch {
				// best effort
			}
			return {
				state,
				error: machine?.error ?? null,
				stats,
				instructions,
				cpu,
				lastReset,
				diag,
				serialBytes: stats?.serial.bytes ?? 0,
				serialText: serial?.textContent ?? "",
				canvasWidth: canvas?.width ?? 0,
				canvasHeight: canvas?.height ?? 0,
				screenshot: machine && state === "running" ? machine.screenshot() : null,
			};
		});
		Object.assign(checkpoint, {
			state: diagnostics.state,
			error: diagnostics.error,
			instructions: diagnostics.instructions ?? null,
			cpu: diagnostics.cpu ?? null,
			lastReset: diagnostics.lastReset ?? null,
			diag: diagnostics.diag ?? null,
			serialBytes: diagnostics.serialBytes,
			canvasWidth: diagnostics.canvasWidth,
			canvasHeight: diagnostics.canvasHeight,
			mediaDisks: diagnostics.stats?.mediaDisks ?? [],
			persistence: diagnostics.stats?.persistence ?? [],
			cpus: diagnostics.stats?.cpus ?? null,
			uptimeMs: diagnostics.stats?.uptimeMs ?? null,
		});
		if (diagnostics.screenshot) {
			const png = Buffer.from(diagnostics.screenshot.split(",")[1], "base64");
			// An unchanged screen is not written again: a desktop frame is ~1 MB.
			const name = lastFrame && lastFrame.png.equals(png) ? lastFrame.name : `canvas-${String(elapsed).padStart(6, "0")}.png`;
			if (name !== lastFrame?.name) writeFileSync(path.join(OUT, name), png);
			lastFrame = { name, png };
			checkpoint.screenshot = name;
			const image = await page.evaluate(() => {
				const canvas = document.querySelector("#screen_container canvas");
				if (!canvas) return null;
				const context = canvas.getContext("2d");
				const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
				let lit = 0;
				const colours = new Set();
				for (let index = 0; index + 2 < data.length; index += 4) {
					if (data[index] || data[index + 1] || data[index + 2]) {
						lit++;
						colours.add((data[index] << 16) | (data[index + 1] << 8) | data[index + 2]);
					}
				}
				return { lit, colours: colours.size };
			});
			checkpoint.canvasLit = image?.lit ?? 0;
			checkpoint.canvasColours = image?.colours ?? 0;
		} else {
			checkpoint.canvasLit = null;
			checkpoint.canvasColours = null;
		}
		if (checkpoint.serialBytes > 0) {
			writeFileSync(path.join(OUT, "serial.txt"), diagnostics.serialText ?? "");
			checkpoint.serialTail = (diagnostics.serialText ?? "").slice(-2000);
		}
	} catch (error) {
		checkpoint.error = `snapshot failed: ${error.message}`;
	}
	return checkpoint;
}
