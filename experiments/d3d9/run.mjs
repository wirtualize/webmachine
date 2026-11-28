#!/usr/bin/env node
/**
 * Direct3D 9 gate: Hangover 11.16 wined3d on Debian 13 aarch64.
 *
 *   node experiments/d3d9/run.mjs [--fresh] [--reuse] [--disk 8] [--mem 4096]
 *                                 [--runs 3] [--reboot] [--json FILE]
 *
 * Boots the pinned Debian image with an 8 GiB data disk, installs the pinned
 * Hangover 11.16 release and a minimal X/GL stack (Xvfb + Mesa), creates a
 * prefix, starts Xvfb on :99 and runs an x86-64 console sample that:
 *
 *   Direct3DCreate9 -> CreateDevice(HAL, 64x64) -> Clear -> one triangle
 *   -> Present -> GetRenderTargetData -> LockRect -> print RGB + hash
 *
 * The harness parses the pixels itself; "D3D9-OK" alone is not accepted.
 *
 * Renderer distinction: this Node harness cannot use Unkernel's guest
 * virgl/WebGL2 path (virgl needs the browser page's WebGL2 context), so wined3d
 * talks GLX to Xvfb's Mesa software rasteriser. A passing run is a real D3D9
 * frame through llvmpipe, not a virgl result. The harness records glxinfo and
 * an explicit virpipe attempt so the difference is visible in the report.
 *
 * Nothing large is committed: the 8 GiB disk, Hangover tarball and packages
 * stay in .cache/ or the guest. The report is small JSON.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, truncate as truncateFile, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	bundledBoot,
	bundledKernelUrl,
	checkSupport,
	createImageFromKwsparse,
	createKernel,
	FileDisk,
	loadKernelModule,
} from "unkernel";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};

const fresh = args.includes("--fresh");
const reuse = args.includes("--reuse");
const reboot = args.includes("--reboot");
const runs = Number(option("runs", 3));
const memoryMiB = Number(option("mem", 4096));
const diskGiB = Number(option("disk", 8));
const distroPath = join(root, "apps/web/public/distros/debian.erofs");
const assetsDir = join(root, "experiments/d3d9/assets");
const dataPath = join(root, "experiments/d3d9/.cache/data.img");
const resultsDir = join(root, "experiments/d3d9/results");
const jsonPath = option("json", "");

const HANGOVER_VERSION = "11.16";
const HANGOVER_TARBALL = `hangover_${HANGOVER_VERSION}_debian13_trixie_arm64.tar`;
const HANGOVER_URL = `https://github.com/AndreRH/hangover/releases/download/hangover-${HANGOVER_VERSION}/${HANGOVER_TARBALL}`;
const HANGOVER_BYTES = 293_099_520;
const HANGOVER_SHA256 = "b5493f5903ab3c05f78bf4c03b06ac0005eb26f732437748c1592fefa45e861a";
const HANGOVER_DEBS = [
	"hangover-wine_11.16~trixie_arm64.deb",
	"hangover-libarm64ecfex_11.16_arm64.deb",
	"hangover-libwow64fex_11.16_arm64.deb",
	"hangover-wowbox64_11.16_arm64.deb",
];
const GL_PACKAGES = ["xvfb", "xauth", "mesa-utils", "libgl1-mesa-dri", "libglx-mesa0", "libgl1"];
const prefixPath = "/home/user/.wine-hangover";
const DISPLAY = ":99";
const SAMPLE = "d3d9-64.exe";
const CLEAR_RGB = [0, 0, 64];
const LIMIT_MS = 120_000;

const report = {
	schema: 1,
	timestamp: new Date().toISOString(),
	gate: "failed",
	config: { fresh, reuse, reboot, runs, memoryMiB, diskGiB, prefixPath, display: DISPLAY, limitMs: LIMIT_MS },
	host: {
		node: process.version,
		platform: platform(),
		release: release(),
		arch: process.arch,
		cpu: cpus()[0]?.model ?? "unknown",
		unkernel: (await readFile(join(root, "packages/core/package.json"), "utf8").then(JSON.parse)).dependencies
			.unkernel,
		support: await checkSupport(),
	},
	guest: {},
	tarball: {},
	packages: [],
	hangover: {},
	fixture: {},
	display: {},
	gl: {},
	sample: { runs: [] },
	persistence: {},
	commands: [],
};

let vm;
let disk;
let diskClosed = true;
let bootMs = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gitInfo() {
	const runGit = (argv) => {
		try {
			return execFileSync("git", argv, { cwd: root, encoding: "utf8" }).trim();
		} catch {
			return undefined;
		}
	};
	return { commit: runGit(["rev-parse", "HEAD"]), branch: runGit(["rev-parse", "--abbrev-ref", "HEAD"]) };
}
report.git = gitInfo();

function truncate(text, limit = 6000) {
	if (!text) return "";
	const value = String(text).replaceAll("\r\n", "\n");
	return value.length > limit ? `…[${value.length - limit} chars omitted]\n${value.slice(-limit)}` : value;
}

async function run(label, file, argv, options = {}) {
	const started = performance.now();
	const record = {
		label,
		command: [file, ...argv].join(" "),
		env: options.env ?? undefined,
		...(options.input ? { inputBytes: options.input.byteLength } : {}),
		ms: 0,
		exitCode: null,
		stdout: "",
		stderr: "",
	};
	try {
		const result = await vm.exec(file, argv, {
			...(options.user ? { user: options.user } : {}),
			...(options.env ? { env: options.env } : {}),
			...(options.input ? { input: options.input } : {}),
			...(options.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {}),
		});
		record.exitCode = result.exitCode;
		record.signal = result.signal;
		record.stdout = truncate(result.stdout, options.full ? 20000 : 6000);
		record.stderr = truncate(result.stderr, options.full ? 20000 : 6000);
	} catch (error) {
		record.error = String(error?.message ?? error);
		if (/ABORTED|TimeoutError/i.test(record.error)) record.timedOut = true;
	}
	record.ms = Math.round(performance.now() - started);
	report.commands.push(record);
	console.log(`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` error=${record.error}` : ""}`);
	if (!args.includes("--verbose") && (record.exitCode !== 0 || record.error)) {
		if (record.stdout) console.log(`    stdout: ${truncate(record.stdout, 2000)}`);
		if (record.stderr) console.log(`    stderr: ${truncate(record.stderr, 2000)}`);
	}
	return record;
}

async function waitReady() {
	for (let attempt = 0; attempt < 120; attempt++) {
		try {
			const result = await vm.exec("true", []);
			if (result.exitCode === 0) return;
		} catch {
			// The guest's kwtty is not up yet.
		}
		await sleep(250);
	}
	throw new Error("guest did not become ready within 30 s");
}

async function bootGuest(label) {
	disk = new FileDisk(dataPath);
	diskClosed = false;
	const started = performance.now();
	vm = await createKernel({
		distro: distroPath,
		disks: [disk],
		memoryMiB,
		display: false,
		jit: true,
		net: { kind: "net", backend: { kind: "direct" } },
	});
	const outputReader = vm.output.getReader();
	void (async () => {
		try {
			for (;;) {
				const { done, value } = await outputReader.read();
				if (done) return;
				if (value) process.stderr.write(value);
			}
		} catch {
			// The stream closes when the kernel exits.
		}
	})();
	await waitReady();
	if (diskGiB * 1024 ** 3 > 4 * 1024 ** 3) {
		const probe = await run("resize2fs probe", "sh", ["-c", "command -v resize2fs || true"]);
		if (probe.stdout.trim()) {
			const resize = await run("resize2fs /dev/wdb", "sudo", ["resize2fs", "/dev/wdb"], {
				timeout: 120_000,
			});
			report.guest.resize = {
				exitCode: resize.exitCode,
				stdout: resize.stdout.trim(),
				stderr: resize.stderr.trim(),
			};
		} else {
			report.guest.resize = { skipped: true, reason: "resize2fs absent; unkernel kw-data grows /data" };
		}
	}
	bootMs = Math.round(performance.now() - started);
	console.log(`${label}: booted in ${bootMs} ms (${memoryMiB} MiB, ${diskGiB} GiB data disk)`);
	return bootMs;
}

async function shutdown() {
	if (!vm) return;
	const exited = vm.exited;
	try {
		await vm.exec("sudo", ["poweroff"], { signal: AbortSignal.timeout(30_000) });
	} catch {
		// poweroff closes the vsock connection; the kernel still exits.
	}
	const result = await Promise.race([exited, sleep(15_000).then(() => null)]);
	if (!result) {
		await vm.stop().catch(() => undefined);
	} else {
		report.persistence.exit = result;
	}
	vm = undefined;
	if (!diskClosed) {
		disk?.close();
		diskClosed = true;
	}
}

async function ensureDataDisk() {
	const targetBytes = diskGiB * 1024 ** 3;
	if (fresh) {
		await rm(dataPath, { force: true });
		await rm(`${dataPath}.kwsnap`, { force: true });
	}
	let info = await stat(dataPath).catch(() => undefined);
	if (info && info.size !== targetBytes) {
		console.log(`data disk is ${info.size} bytes, requested ${targetBytes}; recreating`);
		await rm(dataPath, { force: true });
		await rm(`${dataPath}.kwsnap`, { force: true });
		info = undefined;
	}
	if (!info) {
		const module = await loadKernelModule(await readFile(bundledKernelUrl));
		const template = bundledBoot(module).datadisk;
		if (!template) throw new Error("the bundled kernel has no data-disk template");
		await mkdir(dirname(dataPath), { recursive: true });
		const created = await createImageFromKwsparse(dataPath, template);
		if (targetBytes > created.size) await truncateFile(dataPath, targetBytes);
		console.log(`created data disk ${dataPath} (${targetBytes} bytes, ${created.blocks} blocks)`);
		report.guest.dataDisk = { path: relative(root, dataPath), ...created, size: targetBytes, created: true };
	} else {
		report.guest.dataDisk = {
			path: relative(root, dataPath),
			size: info.size,
			allocatedBytes: Number(info.blocks) * 512,
			created: false,
		};
	}
	const final = await stat(dataPath);
	report.guest.dataDisk.requestedBytes = targetBytes;
	report.guest.dataDisk.allocatedBytes = Number(final.blocks) * 512;
}

class GateBlocked extends Error {}

function assertContains(record, needle, phaseName) {
	const text = `${record.stdout}\n${record.stderr}`;
	if (!text.includes(needle)) {
		throw new GateBlocked(
			`${phaseName}: expected ${needle} in output, got exit ${record.exitCode}: ${truncate(text, 2000)}`,
		);
	}
	if (record.exitCode !== 0) {
		throw new GateBlocked(`${phaseName}: ${needle} printed but exit code is ${record.exitCode}`);
	}
}

function statistics(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
	return {
		min: sorted[0],
		median: at(0.5),
		p95: at(0.95),
		max: sorted[sorted.length - 1],
	};
}

function peMachine(bytes) {
	if (bytes.length < 0x40 || bytes.toString("latin1", 0, 2) !== "MZ") return undefined;
	const lfanew = bytes.readUInt32LE(0x3c);
	if (bytes.toString("latin1", lfanew, lfanew + 4) !== "PE\0\0") return undefined;
	return bytes.readUInt16LE(lfanew + 4);
}

async function prepareGuest() {
	await run("apt-get update", "sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update"], {
		timeout: 600_000,
	});
	const deps = await run(
		"apt-get install curl ca-certificates",
		"sudo",
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", "curl", "ca-certificates"],
		{ timeout: 600_000 },
	);
	if (deps.exitCode !== 0) throw new GateBlocked(`could not install curl/ca-certificates (exit ${deps.exitCode})`);
}

async function downloadHangover() {
	console.log(`\nPhase 1 — download Hangover ${HANGOVER_VERSION}`);
	const curl = await run(
		"curl hangover tarball",
		"curl",
		["-fL", "--retry", "3", "--retry-delay", "2", "-o", `/tmp/${HANGOVER_TARBALL}`, HANGOVER_URL],
		{ timeout: 900_000 },
	);
	if (curl.exitCode !== 0) throw new GateBlocked(`Hangover download failed (exit ${curl.exitCode}): ${curl.stderr}`);
	const size = await run("tarball size", "stat", ["-c", "%s", `/tmp/${HANGOVER_TARBALL}`]);
	const hash = await run("tarball sha256", "sha256sum", [`/tmp/${HANGOVER_TARBALL}`]);
	const sha256 = hash.stdout.trim().split(/\s+/)[0];
	report.tarball = { version: HANGOVER_VERSION, url: HANGOVER_URL, bytes: Number(size.stdout.trim()), sha256 };
	if (Number(size.stdout.trim()) !== HANGOVER_BYTES || sha256 !== HANGOVER_SHA256) {
		throw new GateBlocked(
			`Hangover tarball mismatch: ${size.stdout.trim()} bytes, sha256 ${sha256}; expected ${HANGOVER_BYTES}, ${HANGOVER_SHA256}`,
		);
	}
	const extract = await run("tar extract", "sh", [
		"-c",
		`mkdir -p /tmp/hangover && tar -xf /tmp/${HANGOVER_TARBALL} -C /tmp/hangover`,
	], { timeout: 300_000 });
	if (extract.exitCode !== 0) throw new GateBlocked(`tar extract failed: ${extract.stderr}`);
	await run("remove tarball", "rm", ["-f", `/tmp/${HANGOVER_TARBALL}`]);
}

async function installHangover() {
	console.log(`\nPhase 2 — install Hangover ${HANGOVER_VERSION}`);
	const paths = HANGOVER_DEBS.map((name) => `/tmp/hangover/${name}`);
	const install = await run(
		"apt-get install hangover debs",
		"sudo",
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", ...paths],
		{ timeout: 1_200_000 },
	);
	report.hangover.install = { ms: install.ms, exitCode: install.exitCode, stderr: install.stderr };
	if (install.exitCode !== 0) {
		const df = await run("disk after failed install", "df", ["-h", "/", "/data"]);
		report.hangover.install.df = df.stdout.trim();
		throw new GateBlocked(`Hangover install failed (exit ${install.exitCode}): ${install.stderr.slice(-2000)}`);
	}
	await run("remove debs", "rm", ["-rf", "/tmp/hangover"]);
	await inspectHangover();
}

async function inspectHangover() {
	const versions = await run("package versions", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\t${Architecture}\\t${Installed-Size}\\n",
		"hangover-wine",
		"hangover-libarm64ecfex",
		"hangover-libwow64fex",
		"hangover-wowbox64",
	]);
	report.packages = versions.stdout
		.trim()
		.split("\n")
		.map((line) => line.split("\t"))
		.filter((fields) => fields.length === 4 && /^hangover-/.test(fields[0]))
		.map(([name, version, arch, sizeKiB]) => ({
			name,
			version,
			arch,
			installedMiB: Math.round((Number(sizeKiB) / 1024) * 10) / 10,
		}));
	const loader = await run("wine loader", "sh", [
		"-c",
		"ls -l /usr/bin/wine /usr/lib/wine/aarch64-windows/libarm64ecfex.dll; head -c 20 /usr/bin/wine | od -An -tx1; sha256sum /usr/lib/wine/aarch64-windows/libarm64ecfex.dll; ls /usr/lib/wine/aarch64-windows/d3d9.dll /usr/lib/wine/aarch64-windows/wined3d.dll 2>&1 || true",
	]);
	report.hangover.loader = loader.stdout.trim();
	const df = await run("guest disk", "df", ["-h", "/", "/data"]);
	report.hangover.disk = df.stdout.trim();
}

async function installedPackages() {
	const query = await run("existing hangover packages", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\n",
		...HANGOVER_DEBS.map((name) => name.split("_")[0]),
	]);
	report.reuse = {
		requested: reuse,
		packages: query.stdout.trim(),
		allPresent: HANGOVER_DEBS.every((name) => query.stdout.includes(name.split("_")[0])),
	};
	return report.reuse.allPresent;
}

async function installGlStack() {
	console.log("\nPhase 3 — Xvfb + Mesa GL (software rasteriser)");
	const install = await run(
		"apt-get install xvfb mesa",
		"sudo",
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", ...GL_PACKAGES],
		{ timeout: 900_000 },
	);
	report.display.install = { ms: install.ms, exitCode: install.exitCode, stderr: install.stderr };
	if (install.exitCode !== 0) throw new GateBlocked(`Xvfb/Mesa install failed (exit ${install.exitCode}): ${install.stderr.slice(-2000)}`);
	const versions = await run("gl package versions", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\t${Architecture}\\n",
		...GL_PACKAGES,
	]);
	report.display.packages = versions.stdout.trim();
}

function wineEnv(extra = {}) {
	return {
		WINEPREFIX: prefixPath,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		DISPLAY,
		...extra,
	};
}

async function winePrefix() {
	console.log("\nPhase 4 — Hangover Wine prefix");
	const version = await run("wine --version", "wine", ["--version"], { env: { WINEDEBUG: "-all" } });
	report.hangover.version = (version.stdout || version.stderr).trim();
	if (version.exitCode !== 0) throw new GateBlocked(`wine --version failed (exit ${version.exitCode})`);
	const prefixExists = await run("prefix exists", "sh", ["-c", `test -d ${prefixPath} && echo yes || echo no`]);
	if (reuse && prefixExists.stdout.trim() === "yes") {
		report.hangover.prefix = { reused: true, skippedWineboot: true };
	} else {
		const wineboot = await run("wineboot -u", "wineboot", ["-u"], {
			user: "user",
			env: wineEnv(),
			timeout: 600_000,
		});
		report.hangover.prefix = { ms: wineboot.ms, exitCode: wineboot.exitCode, stderr: wineboot.stderr };
		if (wineboot.exitCode !== 0) {
			throw new GateBlocked(`Hangover wineboot -u failed (exit ${wineboot.exitCode}): ${wineboot.stderr.slice(-2000)}`);
		}
	}
	const size = await run("prefix size", "du", ["-sh", prefixPath]);
	report.hangover.prefixSize = size.stdout.trim();
}

async function startDisplay() {
	console.log("\nPhase 5 — Xvfb display and GL renderer");
	const start = await run("start Xvfb", "sh", [
		"-c",
		`pkill -x Xvfb >/dev/null 2>&1 || true; nohup Xvfb ${DISPLAY} -screen 0 320x240x24 -nolisten tcp -ac -noreset >/tmp/xvfb.log 2>&1 & echo $!`,
	]);
	report.display.startPid = start.stdout.trim();
	let glx;
	for (let attempt = 0; attempt < 30; attempt++) {
		glx = await run(`glxinfo -B (${attempt + 1})`, "sh", [
			"-c",
			`DISPLAY=${DISPLAY} LIBGL_ALWAYS_SOFTWARE=1 GALLIUM_DRIVER=llvmpipe glxinfo -B`,
		]);
		if (glx.exitCode === 0 && /OpenGL renderer string/.test(glx.stdout)) break;
		await sleep(500);
	}
	report.gl.glxinfo = glx.stdout.trim();
	report.gl.glxinfoStderr = truncate(glx.stderr, 3000);
	report.gl.renderer = /OpenGL renderer string:\s*(.+)/.exec(glx.stdout)?.[1]?.trim();
	report.gl.version = /OpenGL version string:\s*(.+)/.exec(glx.stdout)?.[1]?.trim();
	console.log(`  GL renderer: ${report.gl.renderer ?? "(none)"}`);
	console.log(`  GL version:  ${report.gl.version ?? "(none)"}`);
	if (glx.exitCode !== 0 || !report.gl.renderer) {
		const log = await run("xvfb log", "sh", ["-c", "tail -30 /tmp/xvfb.log 2>&1 || true"]);
		const foreground = await run("xvfb foreground probe", "sh", [
			"-c",
			`timeout 3 Xvfb ${DISPLAY} -screen 0 320x240x24 -nolisten tcp -ac -noreset`,
		], { timeout: 10_000 });
		report.display.log = log.stdout.trim();
		report.display.foregroundProbe = {
			exitCode: foreground.exitCode,
			stdout: truncate(foreground.stdout, 2000),
			stderr: truncate(foreground.stderr, 2000),
		};
		throw new GateBlocked(`Xvfb/GLX unavailable (glxinfo exit ${glx.exitCode}): ${truncate(glx.stderr, 1500)}`);
	}

	// Honest virgl distinction: the Node harness has no page WebGL2 host, so
	// Mesa's virpipe has no vtest bridge to talk to. Record the exact failure.
	const virpipe = await run("virpipe probe (expected unavailable)", "sh", [
		"-c",
		`DISPLAY=${DISPLAY} GALLIUM_DRIVER=virpipe glxinfo -B`,
	]);
	report.gl.virpipe = {
		exitCode: virpipe.exitCode,
		stdout: truncate(virpipe.stdout, 2000),
		stderr: truncate(virpipe.stderr, 3000),
		available: virpipe.exitCode === 0 && /virgl/i.test(virpipe.stdout),
	};
}

async function installFixture() {
	const bytes = await readFile(join(assetsDir, SAMPLE));
	const machine = peMachine(bytes);
	if (machine !== 0x8664) {
		throw new GateBlocked(`${SAMPLE}: PE machine 0x${machine?.toString(16)}, expected 0x8664`);
	}
	report.fixture = {
		name: SAMPLE,
		machine: `0x${machine.toString(16)}`,
		bytes: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	};
	const record = await run("write sample", "sh", [
		"-c",
		`cat > /home/user/${SAMPLE} && chmod 0755 /home/user/${SAMPLE}`,
	], { user: "user", input: bytes, timeout: 30_000 });
	if (record.exitCode !== 0) throw new GateBlocked(`could not write ${SAMPLE}: ${record.stderr}`);
	console.log(`  fixture: ${SAMPLE} (PE ${report.fixture.machine}), ${bytes.byteLength} bytes`);
}

function parseSample(record) {
	const text = `${record.stdout}\n${record.stderr}`;
	const pixel = /inside=(\d+),(\d+),(\d+) outside=(\d+),(\d+),(\d+)/.exec(text);
	const nonzero = /nonzero=(\d+)\/(\d+) pitch=(-?\d+) fnv1a32=([0-9a-f]+)/.exec(text);
	const present = /present hr=0x([0-9a-f]+)/i.exec(text);
	const device = /device=(\w+) swvp window=(hidden|shown)/.exec(text);
	const adapter = /adapter=(.+)/.exec(text);
	const parsed = {
		exitCode: record.exitCode,
		ms: record.ms,
		present: present?.[1],
		device: device?.[1],
		window: device?.[2],
		adapter: adapter?.[1]?.trim(),
		inside: pixel ? [Number(pixel[1]), Number(pixel[2]), Number(pixel[3])] : undefined,
		outside: pixel ? [Number(pixel[4]), Number(pixel[5]), Number(pixel[6])] : undefined,
		nonzero: nonzero ? { lit: Number(nonzero[1]), total: Number(nonzero[2]), pitch: Number(nonzero[3]), fnv1a32: nonzero[4] } : undefined,
		okToken: /D3D9-OK/.test(text),
	};
	const same = parsed.inside && parsed.outside &&
		parsed.inside[0] === parsed.outside[0] &&
		parsed.inside[1] === parsed.outside[1] &&
		parsed.inside[2] === parsed.outside[2];
	parsed.pixelChecks = {
		outsideIsClear: parsed.outside
			? parsed.outside[0] === CLEAR_RGB[0] && parsed.outside[1] === CLEAR_RGB[1] && parsed.outside[2] === CLEAR_RGB[2]
			: false,
		insideDiffers: Boolean(parsed.inside && !same),
		nonblank: Boolean(parsed.nonzero && parsed.nonzero.lit > 0),
		presentSucceeded: parsed.present?.toLowerCase() === "00000000",
	};
	parsed.ok =
		record.exitCode === 0 &&
		parsed.okToken &&
		parsed.device === "HAL" &&
		parsed.pixelChecks.outsideIsClear &&
		parsed.pixelChecks.insideDiffers &&
		parsed.pixelChecks.nonblank &&
		parsed.pixelChecks.presentSucceeded;
	return parsed;
}

async function runSample() {
	console.log("\nPhase 6 — x86-64 D3D9 sample under Hangover/wined3d");
	// One diagnostic run first: +d3d9/+d3d names the adapter and GL path.
	const diagnostic = await run(`wine ${SAMPLE} +d3d9,+d3d`, "wine", [`/home/user/${SAMPLE}`], {
		user: "user",
		env: wineEnv({ WINEDEBUG: "+d3d9,+d3d" }),
		timeout: 300_000,
		full: true,
	});
	const diagnosticText = `${diagnostic.stdout}\n${diagnostic.stderr}`;
	report.sample.diagnostic = {
		exitCode: diagnostic.exitCode,
		ms: diagnostic.ms,
		parsed: parseSample(diagnostic),
		glRendererLog: /GL_RENDERER[^\n]*/i.exec(diagnosticText)?.[0],
		wined3dLines: diagnosticText
			.split("\n")
			.filter((line) => /d3d9|wined3d|GL_RENDERER|OpenGL/i.test(line))
			.slice(-40)
			.join("\n"),
	};

	const samples = [];
	for (let index = 0; index < runs; index++) {
		const record = await run(`wine ${SAMPLE} #${index + 1}`, "wine", [`/home/user/${SAMPLE}`], {
			user: "user",
			env: wineEnv(),
			timeout: 300_000,
		});
		const parsed = parseSample(record);
		report.sample.runs.push(parsed);
		samples.push(parsed);
		if (!parsed.ok) break;
	}
	report.sample.startupMs = samples.map((sample) => sample.ms);
	if (samples.length) report.sample.startupStats = statistics(report.sample.startupMs);
	report.sample.ok = samples.length === runs && samples.every((sample) => sample.ok);
	report.sample.first = samples[0];
	if (!report.sample.ok) {
		const failure = await run("wineserver -k after failure", "wineserver", ["-k"], { user: "user", env: wineEnv() });
		report.sample.failure = {
			exitCode: failure.exitCode,
			stderr: failure.stderr,
			last: samples[samples.length - 1],
		};
	}
	console.log(
		`  D3D9-OK ${samples.filter((sample) => sample.ok).length}/${runs}` +
			(report.sample.startupStats ? `, median ${report.sample.startupStats.median} ms` : ""),
	);
}

async function persistencePhase() {
	console.log("\nPhase 7 — persistence across reboot");
	report.persistence.ok = false;
	await run("sync", "sync", []);
	await shutdown();
	const rebootStarted = performance.now();
	await bootGuest("reboot");
	report.persistence.rebootBootMs = bootMs;
	report.persistence.rebootWallMs = Math.round(performance.now() - rebootStarted);
	await startDisplay();
	const record = await run(`wine ${SAMPLE} after reboot`, "wine", [`/home/user/${SAMPLE}`], {
		user: "user",
		env: wineEnv(),
		timeout: 300_000,
	});
	const parsed = parseSample(record);
	report.persistence.sample = parsed;
	report.persistence.ok = parsed.ok;
	if (!parsed.ok) throw new GateBlocked(`sample failed after reboot (exit ${record.exitCode})`);
	console.log(`after reboot: D3D9-OK=${parsed.ok}, ${parsed.ms} ms, outside=${parsed.outside?.join(",")}`);
}

async function main() {
	const distroBytes = await readFile(distroPath).catch(() => undefined);
	if (!distroBytes) throw new Error(`${distroPath} is missing: run \`node scripts/fetch-distro.mjs debian\``);
	report.guest.distro = {
		path: relative(root, distroPath),
		bytes: distroBytes.byteLength,
		sha256: createHash("sha256").update(distroBytes).digest("hex"),
	};
	await ensureDataDisk();
	await mkdir(resultsDir, { recursive: true });

	try {
		await bootGuest("boot");
		const identity = await run("guest identity", "sh", [
			"-c",
			"uname -m; head -3 /etc/os-release; id; nproc; free -m | head -2; df -h / /data",
		]);
		report.guest.identity = identity.stdout.trim();
		report.guest.bootMs = bootMs;
		await prepareGuest();
		const haveHangover = await installedPackages();
		if (reuse && haveHangover) {
			console.log("\nPhase 1-2 — reuse installed Hangover packages (--reuse)");
			report.hangover.install = { skipped: true, reuse: true };
			await inspectHangover();
		} else {
			await downloadHangover();
			await installHangover();
		}
		await installGlStack();
		await winePrefix();
		await installFixture();
		await startDisplay();
		await runSample();
		report.gate = report.sample.ok ? "passed" : "blocked";
		if (report.gate === "passed" && reboot) await persistencePhase();
	} catch (error) {
		report.error = String(error?.message ?? error);
		report.gate = error instanceof GateBlocked ? "blocked" : "failed";
		console.error(`\n${report.gate.toUpperCase()}: ${report.error}`);
	} finally {
		await shutdown().catch(() => undefined);
		const reportFile =
			jsonPath ||
			join(resultsDir, `${report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-d3d9.json`);
		await writeFile(reportFile, JSON.stringify(report, null, "\t") + "\n");
		console.log(`\nreport: ${reportFile}`);
	}
	process.exitCode = report.gate === "passed" ? 0 : 1;
}

await main();
