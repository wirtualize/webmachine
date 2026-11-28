#!/usr/bin/env node
/**
 * FEX / Hangover gate for Unkernel's Debian 13 aarch64 guest.
 *
 *   node experiments/fex/run.mjs [--fresh] [--mem 4096] [--runs 5]
 *                                [--no-reboot] [--json FILE]
 *
 * Debian 13 has no fex-emu or hangover packages (checked with apt-cache), so
 * this boots the same Debian image as the Wine gate, records that package
 * probe, downloads the pinned Hangover 11.16 Debian 13 arm64 release, installs
 * it, and compares:
 *
 *   native control   wine arm64-42.exe   (aarch64 PE, ARM-42)
 *   ARM64EC + FEX    wine x64-42.exe     (x86-64 PE, X64-42)
 *
 * Hangover is native aarch64 Wine; only the application PE is emulated (by
 * libarm64ecfex.dll, FEX 2608 in this release). The x86-64 PE therefore
 * exercises exactly the ARM64EC/FEX path the Wine report named as the
 * alternative to running all of Wine under Box64. Both fixtures are 3 KiB
 * console programs that import only KERNEL32.dll.
 *
 * Every expected output is asserted; a missing output or non-zero exit turns
 * the gate into an explicit "blocked" record with the captured error. The
 * script then reboots on the same 4 GiB data disk and re-runs both fixtures.
 *
 * No Wine, FEX, Hangover or disk image is committed. The report under
 * experiments/fex/results/ is small JSON.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, truncate as truncateFile, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { dirname, join } from "node:path";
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
const reboot = !args.includes("--no-reboot");
const runs = Number(option("runs", 5));
const memoryMiB = Number(option("mem", 4096));
// Hangover installs 2.4 GiB and its prefix needs ~1.2 GiB. The Wine gate's
// 4 GiB disk (the default here, to reproduce the recorded blocker) fills up
// during `wineboot`; pass `--disk 8` to try the larger disk.
const diskGiB = Number(option("disk", 4));
const distroPath = join(root, "apps/web/public/distros/debian.erofs");
const assetsDir = join(root, "experiments/fex/assets");
const dataPath = join(root, "experiments/fex/.cache/data.img");
const resultsDir = join(root, "experiments/fex/results");
const jsonPath = option("json", "");

// Pinned upstream release (2026-08-30). The tarball holds four .debs plus an
// unused DXVK archive; the hash and size are asserted after the download.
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

// Measured on 2026-11-28 in the same Debian 13 aarch64 guest:
// experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json
const BOX64_BASELINE_MS = 42_300;
const X64_LIMIT_MS = 120_000;
const prefixPath = "/home/user/.wine-hangover";

const report = {
	schema: 1,
	timestamp: new Date().toISOString(),
	gate: "failed",
	config: { fresh, reboot, runs, memoryMiB, diskGiB, prefixPath, x64LimitMs: X64_LIMIT_MS },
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
	availability: {},
	tarball: {},
	packages: [],
	hangover: {},
	native: {},
	x64: {},
	comparison: { box64MedianMs: BOX64_BASELINE_MS },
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
	return { commit: runGit(["rev-parse", "HEAD"]), branch: runGit(["--abbrev-ref", "HEAD"]) };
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
		record.stdout = truncate(result.stdout);
		record.stderr = truncate(result.stderr);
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
		const resize = await run("resize2fs /dev/wdb", "sudo", ["resize2fs", "/dev/wdb"], {
			timeout: 120_000,
		});
		report.guest.resize = { exitCode: resize.exitCode, stdout: resize.stdout.trim(), stderr: resize.stderr.trim() };
	}
	bootMs = Math.round(performance.now() - started);
	console.log(`${label}: booted in ${bootMs} ms (${memoryMiB} MiB, data disk)`);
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
		// The template is 4 GiB; grow the sparse file and resize ext4 online in
		// the guest (see bootGuest). The disk is a raw filesystem, no partition.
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

function relative(from, to) {
	return to.slice(from.length + 1);
}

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

class GateBlocked extends Error {}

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

async function availabilityPhase() {
	console.log("\nPhase 0 — what Debian 13 aarch64 actually offers");
	const policy = await run(
		"apt-cache policy fex/hangover",
		"apt-cache",
		["policy", "fex-emu", "fex-emu-binfmt", "fex-emu-rootfs", "hangover-wine", "hangover-libarm64ecfex"],
	);
	const search = await run("apt-cache search fex/hangover", "sh", [
		"-c",
		"apt-cache search --names-only '^(fex|hangover)' | head -20",
	]);
	const box64 = await run("apt-cache policy box64", "apt-cache", ["policy", "box64"]);
	report.availability = {
		aptPolicy: policy.stdout.trim(),
		aptPolicyStderr: policy.stderr.trim(),
		search: search.stdout.trim(),
		box64: box64.stdout.trim(),
		// apt-cache prints nothing and exits 0 for unknown package names.
		fexPresent: /fex-emu/.test(policy.stdout),
		hangoverPresent: /hangover/.test(policy.stdout),
	};
	console.log(
		`  fex-emu in apt: ${report.availability.fexPresent}; hangover in apt: ${report.availability.hangoverPresent}`,
	);
}

async function prepareGuest() {
	await run("apt-get update", "sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update"], {
		timeout: 600_000,
	});
	const deps = await run(
		"apt-get install curl ca-certificates",
		"sudo",
		[
			"env",
			"DEBIAN_FRONTEND=noninteractive",
			"apt-get",
			"install",
			"-y",
			"--no-install-recommends",
			"curl",
			"ca-certificates",
		],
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
	], {
		timeout: 300_000,
	});
	if (extract.exitCode !== 0) throw new GateBlocked(`tar extract failed: ${extract.stderr}`);
	const listing = await run("tarball contents", "ls", ["-l", "/tmp/hangover"]);
	report.tarball.contents = listing.stdout.trim();
	await run("remove tarball", "rm", ["-f", `/tmp/${HANGOVER_TARBALL}`]);
}

async function installHangover() {
	console.log(`\nPhase 2 — install Hangover ${HANGOVER_VERSION}`);
	const paths = HANGOVER_DEBS.map((name) => `/tmp/hangover/${name}`);
	const install = await run(
		"apt-get install hangover debs",
		"sudo",
		[
			"env",
			"DEBIAN_FRONTEND=noninteractive",
			"apt-get",
			"install",
			"-y",
			"--no-install-recommends",
			...paths,
		],
		{ timeout: 1_200_000 },
	);
	report.hangover.install = { ms: install.ms, exitCode: install.exitCode, stderr: install.stderr };
	if (install.exitCode !== 0) {
		const df = await run("disk after failed install", "df", ["-h", "/", "/data"]);
		report.hangover.install.df = df.stdout.trim();
		throw new GateBlocked(`Hangover install failed (exit ${install.exitCode}): ${install.stderr.slice(-2000)}`);
	}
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
		"ls -l /usr/bin/wine /usr/bin/wineserver /usr/lib/wine/aarch64-windows/libarm64ecfex.dll; head -c 20 /usr/bin/wine | od -An -tx1; sha256sum /usr/lib/wine/aarch64-windows/libarm64ecfex.dll",
	]);
	report.hangover.loader = loader.stdout.trim();
	report.hangover.fexDllSha256 = loader.stdout.trim().split("\n").pop()?.split(/\s+/)[0];
	const fexStrings = await run("fex dll strings", "sh", [
		"-c",
		"strings /usr/lib/wine/aarch64-windows/libarm64ecfex.dll | grep -m 5 -E 'FEX-|FEX [0-9]|2608' || true",
	]);
	report.hangover.fexStrings = fexStrings.stdout.trim();
	await run("remove debs", "rm", ["-rf", "/tmp/hangover"]);
	const df = await run("guest disk after install", "df", ["-h", "/", "/data"]);
	report.hangover.disk = df.stdout.trim();
}

async function installFixtures() {
	for (const name of ["x64-42.exe", "arm64-42.exe"]) {
		const bytes = await readFile(join(assetsDir, name));
		const record = await run(
			`write ${name}`,
			"sh",
			["-c", `cat > /home/user/${name} && chmod 0755 /home/user/${name}`],
			{ user: "user", input: bytes, timeout: 30_000 },
		);
		if (record.exitCode !== 0) throw new GateBlocked(`could not write ${name}: ${record.stderr}`);
	}
	const hashes = await run("fixture hashes", "sha256sum", [
		"/home/user/x64-42.exe",
		"/home/user/arm64-42.exe",
	]);
	report.fixtures = { sha256: hashes.stdout.trim() };
}

async function winePhase() {
	console.log("\nPhase 3 — Hangover Wine: native ARM64 control and ARM64EC/FEX");
	const version = await run("wine --version", "wine", ["--version"], { env: { WINEDEBUG: "-all" } });
	report.hangover.version = (version.stdout || version.stderr).trim();
	if (version.exitCode !== 0) throw new GateBlocked(`wine --version failed (exit ${version.exitCode})`);

	const env = {
		WINEPREFIX: prefixPath,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
	};
	const wineboot = await run("wineboot -u", "wineboot", ["-u"], {
		user: "user",
		env,
		timeout: 600_000,
	});
	report.hangover.prefix = { ms: wineboot.ms, exitCode: wineboot.exitCode, stderr: wineboot.stderr };
	if (wineboot.exitCode !== 0) {
		const df = await run("disk after wineboot", "df", ["-h", "/", "/data"]);
		const prefixSize = await run("prefix size after wineboot", "du", ["-sh", prefixPath]);
		report.hangover.afterWineboot = {
			disk: df.stdout.trim(),
			prefix: prefixSize.stdout.trim(),
		};
		throw new GateBlocked(`Hangover wineboot -u failed (exit ${wineboot.exitCode}): ${wineboot.stderr.slice(-2000)}`);
	}
	const size = await run("prefix size", "du", ["-sh", prefixPath]);
	report.hangover.prefixSize = size.stdout.trim();

	const measure = async (phase, exe, needle) => {
		const samples = [];
		for (let index = 0; index < runs; index++) {
			const record = await run(`wine ${exe} #${index + 1}`, "wine", [`/home/user/${exe}`], {
				user: "user",
				env,
				timeout: Math.max(X64_LIMIT_MS * 2, 240_000),
			});
			assertContains(record, needle, phase);
			samples.push({ ms: record.ms, stdout: record.stdout.trim(), exitCode: record.exitCode });
		}
		return samples;
	};

	let nativeOk = false;
	let x64Ok = false;
	const nativeSamples = await measure("native", "arm64-42.exe", "ARM-42");
	report.native.startupMs = nativeSamples.map((sample) => sample.ms);
	report.native.startupStats = statistics(report.native.startupMs);
	report.native.output = nativeSamples[0]?.stdout;
	report.native.ok = true;
	nativeOk = true;
	console.log(`ARM-42 seen ${nativeSamples.length} times; median ${report.native.startupStats.median} ms`);

	// One verbose run to record which emulator DLL Wine loads for an x86-64 PE.
	const loaddll = await run("wine x64-42 +loaddll", "wine", ["/home/user/x64-42.exe"], {
		user: "user",
		env: { ...env, WINEDEBUG: "+loaddll" },
		timeout: Math.max(X64_LIMIT_MS * 2, 240_000),
	});
	report.x64.loaddll = {
		ms: loaddll.ms,
		exitCode: loaddll.exitCode,
		loadedFex: /libarm64ecfex/i.test(`${loaddll.stdout}\n${loaddll.stderr}`),
		tail: truncate(`${loaddll.stdout}\n${loaddll.stderr}`, 2000),
	};
	report.x64.loaderEvidence = report.x64.loaddll.loadedFex
		? "WINEDEBUG=+loaddll names libarm64ecfex.dll"
		: "emulator DLL name not visible in +loaddll output; see x64.loaddll.tail";

	const x64Samples = await measure("x64", "x64-42.exe", "X64-42");
	report.x64.startupMs = x64Samples.map((sample) => sample.ms);
	report.x64.startupStats = statistics(report.x64.startupMs);
	report.x64.output = x64Samples[0]?.stdout;
	report.x64.ok = true;
	x64Ok = true;
	console.log(`X64-42 seen ${x64Samples.length} times; median ${report.x64.startupStats.median} ms`);

	report.x64.ratioVsNative = round1(report.x64.startupStats.median / report.native.startupStats.median);
	report.x64.exceededLimit = report.x64.startupStats.median > X64_LIMIT_MS;
	report.native.ok = nativeOk;
}

function round1(value) {
	return Math.round(value * 10) / 10;
}

async function finishComparison() {
	const nativeMedian = report.native.startupStats?.median;
	const x64Median = report.x64.startupStats?.median;
	report.comparison = {
		box64MedianMs: BOX64_BASELINE_MS,
		box64Source: "experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json",
		nativeMedianMs: nativeMedian,
		x64MedianMs: x64Median,
		ratioVsNative: nativeMedian ? round1(x64Median / nativeMedian) : undefined,
		ratioVsBox64: x64Median ? round1(x64Median / BOX64_BASELINE_MS) : undefined,
		deltaVsBox64Ms: x64Median ? x64Median - BOX64_BASELINE_MS : undefined,
		speedupVsBox64: x64Median ? round1(BOX64_BASELINE_MS / x64Median) : undefined,
		beatsBox64: x64Median ? x64Median < BOX64_BASELINE_MS : undefined,
	};
}

async function persistencePhase() {
	console.log("\nPhase 4 — persistence across reboot");
	report.persistence.ok = false;
	await run("sync", "sync", []);
	await shutdown();
	const rebootStarted = performance.now();
	await bootGuest("reboot");
	report.persistence.rebootBootMs = bootMs;
	report.persistence.rebootWallMs = Math.round(performance.now() - rebootStarted);
	const versions = await run("persisted packages", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\t${Architecture}\\n",
		"hangover-wine",
		"hangover-libarm64ecfex",
	]);
	if (!/hangover-wine/.test(versions.stdout) || !/hangover-libarm64ecfex/.test(versions.stdout)) {
		throw new GateBlocked(`Hangover packages did not survive the reboot: ${versions.stdout}`);
	}
	report.persistence.versions = versions.stdout.trim();
	const env = {
		WINEPREFIX: prefixPath,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
	};
	const native = await run("wine arm64-42 after reboot", "wine", ["/home/user/arm64-42.exe"], {
		user: "user",
		env,
		timeout: 240_000,
	});
	assertContains(native, "ARM-42", "persistence native");
	const x64 = await run("wine x64-42 after reboot", "wine", ["/home/user/x64-42.exe"], {
		user: "user",
		env,
		timeout: 240_000,
	});
	assertContains(x64, "X64-42", "persistence x64");
	report.persistence.arm64Ms = native.ms;
	report.persistence.x64Ms = x64.ms;
	report.persistence.ok = true;
	console.log(`after reboot: ARM-42 ${native.ms} ms, X64-42 ${x64.ms} ms`);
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
		await availabilityPhase();
		await prepareGuest();
		await downloadHangover();
		await installHangover();
		await installFixtures();
		await winePhase();
		await finishComparison();
		if (reboot) await persistencePhase();
		report.gate = report.native.ok && report.x64.ok ? "passed" : "blocked";
	} catch (error) {
		report.error = String(error?.message ?? error);
		report.gate = error instanceof GateBlocked ? "blocked" : "failed";
		console.error(`\n${report.gate.toUpperCase()}: ${report.error}`);
	} finally {
		await shutdown().catch(() => undefined);
		const reportFile =
			jsonPath ||
			join(resultsDir, `${report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-fex-hangover.json`);
		await writeFile(reportFile, JSON.stringify(report, null, "\t") + "\n");
		console.log(`\nreport: ${reportFile}`);
	}
	process.exitCode = report.gate === "passed" ? 0 : 1;
}

await main();
