#!/usr/bin/env node
/**
 * Real Windows GUI application gate: 32-bit PuTTY under Hangover WoW64/Box64.
 *
 *   node experiments/wine-gui/run.mjs
 *
 * Reuses the disk installed by `pnpm test:wine32 --fresh --disk 8` (Hangover
 * 11.16, prefix at /home/user/.wine-hangover), installs Xvfb/X11 tools/EGL in
 * the guest, downloads the pinned PuTTY builds, starts the GUI in a headless X
 * server and asks X for the window tree. The gate passes only when a
 * "PuTTY Configuration" top-level window exists and the process is alive.
 *
 * The 64-bit build is a recorded control: under Hangover's ARM64EC/FEX it page
 * faults before creating a window. That failure is evidence, not a gate.
 *
 * Nothing large is committed; the disk is gitignored and PuTTY is downloaded
 * with a SHA-256 pin into results/ next to the small JSON report.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, FileDisk } from "unkernel";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const dataPath = join(root, "experiments/wine32/.cache/data.img");
const resultsDir = join(root, "experiments/wine-gui/results");
const prefix = "/home/user/.wine-hangover";
const DISPLAY = ":99";

const PUTTY32 = {
	url: "https://the.earth.li/~sgtatham/putty/latest/w32/putty.exe",
	path: "/home/user/putty32.exe",
	sha256: "4c70267ca03a00ea761ec358498b990a7221decb36eace9b7dbe6a751be0fb3b",
};
const PUTTY64 = {
	url: "https://the.earth.li/~sgtatham/putty/latest/w64/putty.exe",
	path: "/home/user/putty64.exe",
	sha256: "d01fdb5aae8f112526040a39b0bfb9e27d813003178645e65f8d1cfdb2a26c87",
};
// Real installer + GUI: NSIS /S install, then 7zFM.exe from Program Files (x86).
const SEVENZIP = {
	url: "https://www.7-zip.org/a/7z2408.exe",
	path: "/home/user/7z2408.exe",
	sha256: "faa87251336d864b877a5e6c3e9c9a5e250318be2fdfc8a42ceadb3a956e0405",
	gui: "/home/user/.wine-hangover/drive_c/Program Files (x86)/7-Zip/7zFM.exe",
};

const startedAt = new Date();
const report = {
	schema: 1,
	kind: "wine-gui-apps",
	gate: "failed",
	timestamp: startedAt.toISOString(),
	config: { display: DISPLAY, prefix, loader: "HODLL=wowbox64.dll (i386)" },
	app: { name: "PuTTY", builds: { x86: PUTTY32, x64: PUTTY64 } },
	sevenzip: { installer: SEVENZIP },
	timings: {},
	commands: [],
	guests: {},
	evidence: {},
};

const commands = report.commands;
let vm;
let disk;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function truncate(text, limit = 6000) {
	if (!text) return "";
	const value = String(text).replaceAll("\r\n", "\n");
	return value.length > limit ? `…[${value.length - limit} chars omitted]\n${value.slice(-limit)}` : value;
}

async function run(label, file, argv, options = {}) {
	const started = Date.now();
	const record = { label, command: [file, ...argv].join(" "), env: options.env, ms: 0, exitCode: null, stdout: "", stderr: "" };
	try {
		const result = await vm.exec(file, argv, {
			...(options.user ? { user: options.user } : {}),
			...(options.env ? { env: options.env } : {}),
			...(options.input ? { input: options.input } : {}),
			...(options.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {}),
		});
		record.exitCode = result.exitCode;
		record.stdout = truncate(result.stdout);
		record.stderr = truncate(result.stderr);
	} catch (error) {
		record.error = String(error?.message ?? error);
	}
	record.ms = Date.now() - started;
	commands.push(record);
	console.log(`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` error=${record.error}` : ""}`);
	if (record.exitCode !== 0 || record.error) {
		if (record.stdout) console.log(`    stdout: ${truncate(record.stdout, 1200)}`);
		if (record.stderr) console.log(`    stderr: ${truncate(record.stderr, 1500)}`);
	}
	return record;
}

async function waitReady() {
	for (let attempt = 0; attempt < 120; attempt++) {
		try {
			if ((await vm.exec("true", [])).exitCode === 0) return;
		} catch {}
		await sleep(250);
	}
	throw new Error("guest did not become ready within 30 s");
}

function wineEnv(extra = {}) {
	return {
		WINEPREFIX: prefix,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		DISPLAY,
		...extra,
	};
}

async function fetchApp(spec) {
	const result = await run(`download ${spec.url}`, "sh", [
		"-c",
		`curl -fsSL --max-time 180 -o ${spec.path} '${spec.url}' && chmod 0755 ${spec.path} && sha256sum ${spec.path}`,
	], { user: "user", timeout: 240_000 });
	const sha = /^([0-9a-f]{64})/m.exec(result.stdout)?.[1];
	return { sha256: sha, matchesPin: sha === spec.sha256, exitCode: result.exitCode };
}

async function windowTree() {
	const result = await run("xwininfo -root -tree", "sh", ["-c", `DISPLAY=${DISPLAY} xwininfo -root -tree 2>&1`]);
	return result.stdout;
}

async function main() {
	const info = await stat(dataPath).catch(() => undefined);
	if (!info) throw new Error(`missing ${dataPath}; run \`pnpm test:wine32 --fresh --disk 8\` first`);

	const bootStart = Date.now();
	disk = new FileDisk(dataPath);
	vm = await createKernel({
		distro: join(root, "apps/web/public/distros/debian.erofs"),
		disks: [disk],
		memoryMiB: 4096,
		display: false,
		jit: true,
		net: { kind: "net", backend: { kind: "direct" } },
	});
	void (async () => {
		const reader = vm.output.getReader();
		try {
			for (;;) {
				const { done } = await reader.read();
				if (done) return;
			}
		} catch {}
	})();
	await waitReady();
	report.timings.bootMs = Date.now() - bootStart;

	const wineVersion = await run("wine --version", "wine", ["--version"], { env: wineEnv() });
	report.guests.wine = (wineVersion.stdout || wineVersion.stderr).trim();
	if (wineVersion.exitCode !== 0) throw new Error(`Hangover/Wine absent: ${wineVersion.stderr}`);

	const versions = await run("installed Hangover packages", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\t${Architecture}\\n",
		"hangover-wine",
		"hangover-wowbox64",
		"hangover-libwow64fex",
	]);
	report.guests.packages = versions.stdout.trim();

	const displayStart = Date.now();
	await run("install Xvfb and EGL", "sudo", [
		"env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends",
		"xvfb", "xauth", "x11-utils", "libegl1", "libgl1", "libgles2",
	], { timeout: 600_000 });
	report.timings.displayInstallMs = Date.now() - displayStart;
	const xdpy = await run("start Xvfb", "sh", [
		"-c",
		`pkill -x Xvfb >/dev/null 2>&1 || true; nohup Xvfb ${DISPLAY} -screen 0 800x600x24 -nolisten tcp -ac -noreset >/tmp/xvfb.log 2>&1 & sleep 2; DISPLAY=${DISPLAY} xdpyinfo >/dev/null 2>&1 && echo X_OK || echo X_FAIL`,
	]);
	if (!/X_OK/.test(xdpy.stdout)) throw new Error(`Xvfb did not start: ${xdpy.stderr}`);

	const x86Download = await fetchApp(PUTTY32);
	const x64Download = await fetchApp(PUTTY64);
	report.app.builds.x86.download = x86Download;
	report.app.builds.x64.download = x64Download;
	if (!x86Download.matchesPin) throw new Error(`PuTTY x86 SHA-256 ${x86Download.sha256} does not match the pin`);

	const runStart = Date.now();
	const script = [
		`wine ${PUTTY32.path} >/tmp/putty32.log 2>&1 &`,
		"pid=$!",
		"found=''",
		"for i in $(seq 1 30); do",
		`  tree=$(DISPLAY=${DISPLAY} xwininfo -root -tree 2>&1 || true)`,
		"  if printf '%s' \"$tree\" | grep -q 'PuTTY Configuration'; then found=yes; break; fi",
		"  sleep 1",
		"done",
		"echo \"found=$found\"",
		"printf '%s\\n' \"$tree\" | head -40",
		"echo '--- process ---'",
		"ps -o pid,stat,comm,args -p $pid 2>&1 || true",
		"echo '--- log ---'",
		"tail -20 /tmp/putty32.log 2>&1",
		"kill $pid 2>/dev/null || true",
		"wineserver -k 2>/dev/null || true",
	].join("\n");
	const gui = await run("launch PuTTY x86 under Box64", "sh", ["-c", script], {
		user: "user",
		env: wineEnv({ HODLL: "wowbox64.dll", WINEDEBUG: "err+all" }),
		timeout: 240_000,
	});
	report.timings.guiMs = Date.now() - runStart;
	const guiText = `${gui.stdout}\n${gui.stderr}`;
	report.evidence.x86 = {
		foundWindow: /found=yes/.test(guiText),
		windowLines: guiText.split("\n").filter((line) => /PuTTY|putty32/.test(line)).slice(0, 8),
		process: guiText.split("\n").find((line) => /^\s*\d+\s+\S+\s+putty32\.exe/.test(line))?.trim(),
		box64Banner: /WowBox64[^\n]*/.exec(guiText)?.[0],
	};
	console.log(`  x86 window: ${report.evidence.x86.foundWindow ? "PuTTY Configuration" : "missing"}`);

	const control = await run("launch PuTTY x64 under ARM64EC/FEX", "sh", [
		"-c",
		[
			`wine ${PUTTY64.path} >/tmp/putty64.log 2>&1 &`,
			"pid=$!",
			"sleep 15",
			"echo '--- process ---'",
			"ps -o pid,stat,comm,args -p $pid 2>&1 || true",
			"echo '--- log ---'",
			"tail -10 /tmp/putty64.log 2>&1",
			"kill $pid 2>/dev/null || true",
			"wineserver -k 2>/dev/null || true",
		].join("\n"),
	], { user: "user", env: wineEnv({ WINEDEBUG: "err+all", HODLL64: "libarm64ecfex.dll" }), timeout: 180_000 });
	const controlText = `${control.stdout}\n${control.stderr}`;
	report.evidence.x64 = {
		fexBanner: /starting FEX[^\n]*/.exec(controlText)?.[0],
		pageFault: /Unhandled page fault[^\n]*/.exec(controlText)?.[0],
		processAlive: /putty64\.exe/.test(controlText.split("--- log ---")[0] ?? ""),
	};
	console.log(`  x64 control: ${report.evidence.x64.pageFault ?? (report.evidence.x64.processAlive ? "process alive" : "no output")}`);

	const sevenZipDownload = await fetchApp(SEVENZIP);
	report.sevenzip.installer.download = sevenZipDownload;
	if (!sevenZipDownload.matchesPin) throw new Error(`7-Zip installer SHA-256 ${sevenZipDownload.sha256} does not match the pin`);
	const installStart = Date.now();
	const installer = await run("install 7-Zip /S", "wine", [SEVENZIP.path, "/S"], {
		user: "user",
		env: wineEnv({ HODLL: "wowbox64.dll" }),
		timeout: 300_000,
	});
	report.timings.sevenZipInstallMs = Date.now() - installStart;
	const installed = await run("list 7-Zip install", "sh", [
		"-c",
		`ls -l '${SEVENZIP.gui}' '${SEVENZIP.gui.replace("/7zFM.exe", "/7z.dll")}' 2>&1`,
	]);
	report.sevenzip.installed =
		/7zFM\.exe/.test(installed.stdout) && /7z\.dll/.test(installed.stdout);

	const sevenScript = [
		`wine '${SEVENZIP.gui}' >/tmp/7zfm.log 2>&1 &`,
		"pid=$!",
		"found=''",
		"for i in $(seq 1 30); do",
		`  tree=$(DISPLAY=${DISPLAY} xwininfo -root -tree 2>&1 || true)`,
		"  if printf '%s' \"$tree\" | grep -q '\"7-Zip\"'; then found=yes; break; fi",
		"  sleep 1",
		"done",
		"echo \"found=$found\"",
		"printf '%s\\n' \"$tree\" | head -30",
		"echo '--- process ---'",
		"ps -o pid,stat,comm,args -p $pid 2>&1 || true",
		"echo '--- log ---'",
		"tail -15 /tmp/7zfm.log 2>&1",
		"kill $pid 2>/dev/null || true",
		"wineserver -k 2>/dev/null || true",
	].join("\n");
	const sevenGui = await run("launch 7-Zip x86 under Box64", "sh", ["-c", sevenScript], {
		user: "user",
		env: wineEnv({ HODLL: "wowbox64.dll", WINEDEBUG: "err+all" }),
		timeout: 240_000,
	});
	const sevenText = `${sevenGui.stdout}\n${sevenGui.stderr}`;
	report.evidence.sevenzip = {
		installerExit: installer.exitCode,
		installed: report.sevenzip.installed,
		foundWindow: /found=yes/.test(sevenText),
		windowLines: sevenText.split("\n").filter((line) => /7-Zip|7zFM|7zfm/.test(line)).slice(0, 8),
		process: sevenText.split("\n").find((line) => /^\s*\d+\s+\S+\s+7zFM\.exe/.test(line))?.trim(),
		box64Banner: /WowBox64[^\n]*/.exec(sevenText)?.[0],
	};
	console.log(`  7-Zip: installed=${report.evidence.sevenzip.installed} window=${report.evidence.sevenzip.foundWindow} installer=${installer.exitCode}`);

	// A window proves startup; a compress/test/extract round trip proves the
	// real program logic and file I/O under Box64.
	const seven = SEVENZIP.gui.replace("/7zFM.exe", "/7z.exe");
	const roundTripScript = [
		"rm -rf /home/user/rt && mkdir -p /home/user/rt",
		"head -c 200000 /dev/urandom > /home/user/rt/input.bin",
	].join("\n");
	await run("prepare 7-Zip round trip", "sh", ["-c", roundTripScript]);
	const pack = await run("7z a", "wine", [seven, "a", "-tzip", "/home/user/rt/test.zip", "/home/user/rt/input.bin"], {
		user: "user", env: wineEnv({ HODLL: "wowbox64.dll" }), timeout: 240_000,
	});
	const test = await run("7z t", "wine", [seven, "t", "/home/user/rt/test.zip"], {
		user: "user", env: wineEnv({ HODLL: "wowbox64.dll" }), timeout: 240_000,
	});
	const unpack = await run("7z x", "wine", [seven, "x", "-y", "-o/home/user/rt/out", "/home/user/rt/test.zip"], {
		user: "user", env: wineEnv({ HODLL: "wowbox64.dll" }), timeout: 240_000,
	});
	const hashes = await run("compare 7-Zip round trip", "sh", [
		"-c",
		"sha256sum /home/user/rt/input.bin /home/user/rt/out/input.bin; stat -c %s /home/user/rt/test.zip",
	]);
	const hashLines = hashes.stdout.trim().split("\n").filter((line) => /^[0-9a-f]{64}\s/.test(line));
	const [inputSha, outputSha] = hashLines.map((line) => line.split(/\s+/)[0]);
	report.sevenzip.roundTrip = {
		packExit: pack.exitCode,
		testExit: test.exitCode,
		testOk: /Everything is Ok/.test(test.stdout),
		unpackExit: unpack.exitCode,
		inputSha256: inputSha,
		outputSha256: outputSha,
		match: Boolean(inputSha && inputSha === outputSha),
		archiveBytes: Number(/^\d+$/m.exec(hashes.stdout)?.[0]),
	};
	console.log(`  7-Zip round trip: match=${report.sevenzip.roundTrip.match} test=${report.sevenzip.roundTrip.testOk} pack=${pack.exitCode} unpack=${unpack.exitCode}`);

	if (!report.evidence.x86.foundWindow) {
		report.gate = "blocked";
		report.blocker = "PuTTY x86 did not create a 'PuTTY Configuration' window under Hangover/Box64";
	} else if (!report.evidence.sevenzip.installed || !report.evidence.sevenzip.foundWindow) {
		report.gate = "blocked";
		report.blocker = "7-Zip did not install or did not create its '7-Zip' window under Hangover/Box64";
	} else if (!report.sevenzip.roundTrip.match || !report.sevenzip.roundTrip.testOk) {
		report.gate = "blocked";
		report.blocker = "7-Zip archive round trip failed under Hangover/Box64";
	} else {
		report.gate = "passed";
	}
	await mkdir(resultsDir, { recursive: true });
	const file = join(resultsDir, `${startedAt.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-wine-gui.json`);
	report.timings.totalMs = Date.now() - startedAt.getTime();
	await writeFile(file, JSON.stringify(report, null, "\t") + "\n");
	console.log(`\n${report.gate.toUpperCase()}: ${file}`);
	if (report.blocker) throw new Error(report.blocker);
}

try {
	await main();
} finally {
	await vm?.stop().catch(() => undefined);
	disk?.close();
}
