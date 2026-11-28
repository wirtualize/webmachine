#!/usr/bin/env node
/**
 * 32-bit Direct3D 9 gate: i386 D3D9 probe under Hangover WoW64/Box64.
 *
 *   node experiments/wine32-d3d9/run.mjs
 *
 * Reuses the disk installed by `pnpm test:wine32 --fresh --disk 8` (Hangover
 * 11.16 + prefix), installs Xvfb/Mesa GLX in the guest, starts Xvfb with the
 * llvmpipe software rasteriser and runs the committed i386 `d3d9-32.exe` three
 * times. The gate parses the probe's own output: HAL device, Present, inside
 * and outside pixels, pitch and FNV hash. A run that cannot print `D3D9-OK`
 * is blocked, never inferred.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, FileDisk } from "unkernel";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const dataPath = join(root, "experiments/wine32/.cache/data.img");
const fixturePath = join(root, "experiments/wine32-d3d9/assets/d3d9-32.exe");
const resultsDir = join(root, "experiments/wine32-d3d9/results");
const prefix = "/home/user/.wine-hangover";
const DISPLAY = ":99";
const CLEAR = [0, 0, 64];
const INSIDE = [191, 32, 32];
const HASH = "7a1f26c5";
const RUNS = Number(process.env.WM_D3D9_32_RUNS ?? 3);

const startedAt = new Date();
const report = {
	schema: 1,
	kind: "wine32-d3d9",
	gate: "failed",
	timestamp: startedAt.toISOString(),
	config: {
		display: DISPLAY,
		prefix,
		loader: "HODLL=wowbox64.dll (i386)",
		renderer: "GALLIUM_DRIVER=llvmpipe LIBGL_ALWAYS_SOFTWARE=1",
		runs: RUNS,
	},
	fixture: {},
	guest: {},
	timings: {},
	runs: [],
	commands: [],
};

const commands = report.commands;
let vm;
let disk;

function truncate(text, limit = 6000) {
	if (!text) return "";
	const value = String(text).replaceAll("\r\n", "\n");
	return value.length > limit ? `…[${value.length - limit} chars omitted]\n${value.slice(-limit)}` : value;
}

async function run(label, file, argv, options = {}) {
	const started = Date.now();
	const record = { label, command: [file, ...argv].join(" "), ms: 0, exitCode: null, stdout: "", stderr: "" };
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

function parse(record) {
	const text = `${record.stdout}\n${record.stderr}`;
	const num = (pattern) => pattern.exec(text)?.[1];
	const pixels = (pattern) => pattern.exec(text)?.[1]?.split(",").map(Number);
	const frame = /nonzero=(\d+)\/(\d+) pitch=(-?\d+) fnv1a32=([0-9a-f]+)/.exec(text);
	return {
		exitCode: record.exitCode,
		ms: record.ms,
		device: num(/device=(\w+)/),
		adapter: num(/adapter=(.+)/),
		present: num(/present hr=0x([0-9a-f]+)/),
		inside: pixels(/inside=([\d,]+)/),
		outside: pixels(/outside=([\d,]+)/),
		nonzero: frame ? { lit: Number(frame[1]), total: Number(frame[2]), pitch: Number(frame[3]), hash: frame[4] } : undefined,
		box64: /WowBox64[^\n]*/.exec(text)?.[0],
		okToken: /D3D9-OK/.test(text),
	};
}

function verdict(parsed) {
	return (
		parsed.exitCode === 0 &&
		parsed.okToken &&
		parsed.device === "HAL" &&
		parsed.present === "00000000" &&
		parsed.outside?.length === 3 &&
		parsed.outside.every((v, i) => v === CLEAR[i]) &&
		parsed.inside?.length === 3 &&
		parsed.inside.some((v, i) => v !== CLEAR[i]) &&
		parsed.nonzero?.lit === parsed.nonzero?.total &&
		parsed.nonzero?.hash === HASH
	);
}

async function waitReady() {
	for (let attempt = 0; attempt < 120; attempt++) {
		try {
			if ((await vm.exec("true", [])).exitCode === 0) return;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error("guest did not become ready within 30 s");
}

async function main() {
	const info = await stat(dataPath).catch(() => undefined);
	if (!info) throw new Error(`missing ${dataPath}; run \`pnpm test:wine32 --fresh --disk 8\` first`);

	const bytes = await readFile(fixturePath);
	const machine = bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4);
	report.fixture = {
		name: "d3d9-32.exe",
		machine: `0x${machine.toString(16).padStart(4, "0")}`,
		bytes: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		expectedMachine: "0x014c",
	};
	if (machine !== 0x014c) throw new Error(`${fixturePath}: PE machine 0x${machine.toString(16)}, expected 0x014c`);

	const bootStart = Date.now();
	disk = new FileDisk(dataPath);
	vm = await createKernel({
		distro: join(root, "apps/web/public/distros/debian.erofs"),
		disks: [disk],
		memoryMiB: 2048,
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

	const wineVersion = await run("wine --version", "wine", ["--version"], { env: { WINEPREFIX: prefix } });
	report.guest.wine = (wineVersion.stdout || wineVersion.stderr).trim();
	if (wineVersion.exitCode !== 0) throw new Error(`Hangover/Wine absent: ${wineVersion.stderr}`);

	const displayStart = Date.now();
	await run("install Xvfb and Mesa GLX", "sudo", [
		"env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends",
		"xvfb", "xauth", "x11-utils", "mesa-utils", "libgl1-mesa-dri", "libglx-mesa0", "libgl1",
	], { timeout: 600_000 });
	report.timings.displayInstallMs = Date.now() - displayStart;

	const install = await run("write d3d9-32.exe", "sh", [
		"-c",
		"cat > /home/user/d3d9-32.exe && chmod 0755 /home/user/d3d9-32.exe && sha256sum /home/user/d3d9-32.exe",
	], { user: "user", input: bytes, timeout: 60_000 });
	report.guest.fixtureSha256 = /^([0-9a-f]{64})/m.exec(install.stdout)?.[1];

	const gl = await run("start Xvfb + glxinfo", "sh", [
		"-c",
		`pkill -x Xvfb >/dev/null 2>&1 || true; nohup Xvfb ${DISPLAY} -screen 0 320x240x24 -nolisten tcp -ac -noreset >/tmp/xvfb.log 2>&1 & sleep 2; DISPLAY=${DISPLAY} GALLIUM_DRIVER=llvmpipe LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B 2>&1 | grep -E 'OpenGL renderer|Accelerated'`,
	]);
	report.guest.glx = gl.stdout.trim();
	if (!/llvmpipe/i.test(gl.stdout)) {
		report.gate = "blocked";
		report.blocker = `Xvfb/GLX did not report llvmpipe: ${truncate(gl.stdout + gl.stderr, 600)}`;
	}

	const env = {
		WINEPREFIX: prefix,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		DISPLAY,
		HODLL: "wowbox64.dll",
		GALLIUM_DRIVER: "llvmpipe",
		LIBGL_ALWAYS_SOFTWARE: "1",
	};

	for (let index = 0; index < RUNS; index++) {
		const result = await run(`wine d3d9-32 #${index + 1}`, "wine", ["/home/user/d3d9-32.exe"], {
			user: "user",
			env,
			timeout: 300_000,
		});
		const parsed = parse(result);
		const ok = verdict(parsed);
		report.runs.push({ ...parsed, ok });
		console.log(
			`  run ${index + 1}: ${ok ? "OK" : "FAIL"} device=${parsed.device} present=0x${parsed.present} inside=${parsed.inside?.join(",")} outside=${parsed.outside?.join(",")} fnv=${parsed.nonzero?.hash} ${parsed.ms} ms`,
		);
	}

	report.timings.totalMs = Date.now() - startedAt.getTime();
	const ok = report.runs.filter((entry) => entry.ok).length;
	if (report.gate !== "blocked" && ok !== RUNS) {
		report.gate = "blocked";
		report.blocker = `${ok}/${RUNS} runs passed the byte checks`;
	}
	if (report.gate !== "blocked") report.gate = "passed";

	await mkdir(resultsDir, { recursive: true });
	const file = join(resultsDir, `${startedAt.toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-wine32-d3d9.json`);
	await writeFile(file, JSON.stringify(report, null, "\t") + "\n");
	console.log(`\n${report.gate.toUpperCase()}: ${file}`);
	if (report.gate !== "passed") throw new Error(report.blocker);
}

try {
	await main();
} finally {
	await vm?.stop().catch(() => undefined);
	disk?.close();
}
