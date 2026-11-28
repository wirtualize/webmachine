#!/usr/bin/env node
/**
 * 32-bit Windows gate: Hangover 11.16 on Debian 13 aarch64.
 *
 *   node experiments/wine32/run.mjs [--fresh] [--disk 8] [--mem 4096]
 *                                   [--runs 5] [--no-reboot] [--json FILE]
 *
 * Boots the pinned Debian image with an 8 GiB data disk, installs the pinned
 * Hangover 11.16 release, creates a prefix and compares:
 *
 *   native control       arm64-42.exe  (aarch64 PE, "ARM-42")
 *   ARM64EC + FEX        x64-42.exe    (x86-64 PE, "X64-42")
 *   32-bit WoW64 CPU     x86-32.exe    (i386 PE, "X86-32")
 *
 * Hangover ships two i386 emulation DLLs: wowbox64.dll (Box64, the default)
 * and libwow64fex.dll (FEX). Hangover selects one with the HODLL environment
 * variable; the gate also writes HKLM\Software\Microsoft\Wow64\x86 so the
 * registry is recorded, but HODLL is what each measured phase sets. Every
 * phase records WINEDEBUG=+loaddll and requires the DLL it asked for to
 * appear, not just the right program output.
 *
 * Every expected output is asserted. Missing output or a non-zero exit is
 * captured as a "blocked" record with the exact loader error and disk state;
 * success is never inferred. No Wine, Hangover, disk image or large asset is
 * committed; only a small JSON report under experiments/wine32/results/.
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
const reboot = !args.includes("--no-reboot");
const reuse = args.includes("--reuse");
const runs = Number(option("runs", 5));
const memoryMiB = Number(option("mem", 4096));
const diskGiB = Number(option("disk", 8));
const distroPath = join(root, "apps/web/public/distros/debian.erofs");
const assetsDir = join(root, "experiments/wine32/assets");
const fexAssetsDir = join(root, "experiments/fex/assets");
const dataPath = join(root, "experiments/wine32/.cache/data.img");
const resultsDir = join(root, "experiments/wine32/results");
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

const BOX64_BASELINE_MS = 42_300;
const LIMIT_MS = 120_000;
const prefixPath = "/home/user/.wine-hangover";
const WOW64_KEY = "HKLM\\Software\\Microsoft\\Wow64\\x86";
const WOWBOX64 = "wowbox64.dll";
const LIBWOW64FEX = "libwow64fex.dll";

const report = {
	schema: 1,
	timestamp: new Date().toISOString(),
	gate: "failed",
	config: { fresh, reuse, reboot, runs, memoryMiB, diskGiB, prefixPath, limitMs: LIMIT_MS, wow64Key: WOW64_KEY },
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
	fixtures: {},
	native: {},
	x64: {},
	x86: { defaultProbe: {}, box64: {}, fex: {} },
	comparison: { box64WineMedianMs: BOX64_BASELINE_MS },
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
		// Newer Unkernel kernels grow /data themselves (`kw-data: grew …`) and
		// the guest may not carry resize2fs. Only run it when it is present;
		// `df` later in the run proves the usable size.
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
	], { timeout: 300_000 });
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
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", "--no-install-recommends", ...paths],
		{ timeout: 1_200_000 },
	);
	report.hangover.install = { ms: install.ms, exitCode: install.exitCode, stderr: install.stderr };
	if (install.exitCode !== 0) {
		const df = await run("disk after failed install", "df", ["-h", "/", "/data"]);
		report.hangover.install.df = df.stdout.trim();
		throw new GateBlocked(`Hangover install failed (exit ${install.exitCode}): ${install.stderr.slice(-2000)}`);
	}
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
	const loader = await run("wine loader and emulator DLLs", "sh", [
		"-c",
		"ls -l /usr/bin/wine /usr/lib/wine/aarch64-windows/libarm64ecfex.dll /usr/lib/wine/aarch64-windows/libwow64fex.dll /usr/lib/wine/aarch64-windows/wowbox64.dll; head -c 20 /usr/bin/wine | od -An -tx1; sha256sum /usr/lib/wine/aarch64-windows/libarm64ecfex.dll /usr/lib/wine/aarch64-windows/libwow64fex.dll /usr/lib/wine/aarch64-windows/wowbox64.dll; echo '-- wow64.dll emulator reference --'; strings /usr/lib/wine/aarch64-windows/wow64.dll | grep -m 3 -iE 'wowbox64|libwow64fex|xtajit' || true",
	]);
	report.hangover.loader = loader.stdout.trim();
	report.hangover.wow64dllHardcodes = /wowbox64\.dll/i.test(loader.stdout)
		? "wow64.dll contains the literal name wowbox64.dll"
		: "wow64.dll does not name wowbox64.dll";
	report.hangover.dllHashes = Object.fromEntries(
		loader.stdout
			.trim()
			.split("\n")
			.filter((line) => /\.dll$/.test(line))
			.map((line) => {
				const [sha, path] = line.split(/\s+/);
				return [path.split("/").pop(), sha];
			}),
	);
	for (const [key, dll] of [["fex", "libwow64fex.dll"], ["box64", "wowbox64.dll"]]) {
		const strings = await run(`${key} dll strings`, "sh", [
			"-c",
			`strings /usr/lib/wine/aarch64-windows/${dll} | grep -m 4 -iE 'Hangover|FEX|Box64|WowBox' || true`,
		]);
		report.hangover[`${key}Strings`] = strings.stdout.trim();
	}
	if (!report.hangover.install?.skipped) await run("remove debs", "rm", ["-rf", "/tmp/hangover"]);
	const df = await run("guest disk", "df", ["-h", "/", "/data"]);
	report.hangover.disk = df.stdout.trim();
}

async function installedPackages() {
	const query = await run("existing hangover packages", "dpkg-query", [
		"-W",
		"-f=${Package}\\t${Version}\\t${Architecture}\\n",
		...HANGOVER_DEBS.map((name) => name.split("_")[0]),
	]);
	report.reuse = {
		requested: reuse,
		packages: query.stdout.trim(),
		allPresent: HANGOVER_DEBS.every((name) => query.stdout.includes(name.split("_")[0])),
	};
	return report.reuse.allPresent;
}

function peMachine(bytes) {
	if (bytes.length < 0x40 || bytes.toString("latin1", 0, 2) !== "MZ") return undefined;
	const lfanew = bytes.readUInt32LE(0x3c);
	if (bytes.toString("latin1", lfanew, lfanew + 4) !== "PE\0\0") return undefined;
	return bytes.readUInt16LE(lfanew + 4);
}

async function installFixtures() {
	// Reuse the two committed ARM64/ARM64EC fixtures from the FEX gate and add
	// the i386 PE. Assert its COFF Machine before it is ever run.
	const fixtures = [
		{ name: "arm64-42.exe", dir: fexAssetsDir, machine: 0xaa64, expect: "ARM-42" },
		{ name: "x64-42.exe", dir: fexAssetsDir, machine: 0x8664, expect: "X64-42" },
		{ name: "x86-32.exe", dir: assetsDir, machine: 0x014c, expect: "X86-32" },
	];
	report.fixtures.files = [];
	for (const fixture of fixtures) {
		const bytes = await readFile(join(fixture.dir, fixture.name));
		const machine = peMachine(bytes);
		if (machine !== fixture.machine) {
			throw new GateBlocked(
				`${fixture.name}: PE machine 0x${machine?.toString(16)}, expected 0x${fixture.machine.toString(16)}`,
			);
		}
		const record = await run(
			`write ${fixture.name}`,
			"sh",
			["-c", `cat > /home/user/${fixture.name} && chmod 0755 /home/user/${fixture.name}`],
			{ user: "user", input: bytes, timeout: 30_000 },
		);
		if (record.exitCode !== 0) throw new GateBlocked(`could not write ${fixture.name}: ${record.stderr}`);
		report.fixtures.files.push({
			name: fixture.name,
			machine: `0x${machine.toString(16).padStart(4, "0")}`,
			bytes: bytes.byteLength,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			expect: fixture.expect,
		});
	}
	console.log(
		`  fixtures: ${report.fixtures.files.map((file) => `${file.name} (${file.machine})`).join(", ")}`,
	);
}

function wineEnv(extra = {}) {
	return {
		WINEPREFIX: prefixPath,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		...extra,
	};
}

async function setWow64(dll) {
	const record = await run(
		`set Wow64\\x86 = ${dll}`,
		"wine",
		["reg", "add", WOW64_KEY, "/ve", "/d", dll, "/f"],
		{ user: "user", env: wineEnv(), timeout: 60_000 },
	);
	if (record.exitCode !== 0) {
		throw new GateBlocked(`could not set ${WOW64_KEY}=${dll} (exit ${record.exitCode}): ${record.stderr}`);
	}
	const query = await run("query Wow64\\x86", "wine", ["reg", "query", WOW64_KEY, "/ve"], {
		user: "user",
		env: wineEnv(),
		timeout: 60_000,
	});
	report.hangover.wow64Registry = query.stdout.trim();
	return query.stdout.includes(dll);
}

async function probeDefault() {
	console.log("\nPhase 4 — unmodified default for a 32-bit PE");
	const record = await run("wine x86-32 default", "wine", ["/home/user/x86-32.exe"], {
		user: "user",
		env: wineEnv({ WINEDEBUG: "+loaddll" }),
		timeout: 120_000,
	});
	const text = `${record.stdout}\n${record.stderr}`;
	report.x86.defaultProbe = {
		exitCode: record.exitCode,
		ms: record.ms,
		stdout: record.stdout,
		stderr: record.stderr,
		ok: record.exitCode === 0 && text.includes("X86-32"),
		loadedWowBox64: /wowbox64/i.test(text),
		loadedLibWow64Fex: /libwow64fex/i.test(text),
		loadedArm64ecFex: /libarm64ecfex/i.test(text),
		missingXtajit: /xtajit/i.test(text),
	};
	console.log(
		`  default exit=${record.exitCode} X86-32=${report.x86.defaultProbe.ok} ` +
			`wowbox64=${report.x86.defaultProbe.loadedWowBox64} libwow64fex=${report.x86.defaultProbe.loadedLibWow64Fex}`,
	);
	if (!report.x86.defaultProbe.ok) {
		await run("wineserver -k after default probe", "wineserver", ["-k"], { user: "user", env: wineEnv() });
	}
}

async function measureEmulator(key, dll, runsCount) {
	console.log(`\nPhase 5 — 32-bit x86 through ${dll}`);
	const configured = await setWow64(dll);
	const samples = [];
	let loaddll;
	for (let index = 0; index < runsCount; index++) {
		// Hangover selects the 32-bit emulator through HODLL (the documented
		// switch). The registry value above is recorded, but it is not what
		// Hangover's wow64.dll necessarily reads.
		const record = await run(`wine x86-32 ${key} #${index + 1}`, "wine", ["/home/user/x86-32.exe"], {
			user: "user",
			env: wineEnv({ HODLL: dll, ...(index === 0 ? { WINEDEBUG: "+loaddll" } : {}) }),
			timeout: 300_000,
		});
		if (index === 0) loaddll = record;
		if (record.exitCode === 0 && `${record.stdout}\n${record.stderr}`.includes("X86-32")) {
			samples.push({ ms: record.ms, exitCode: record.exitCode, stdout: record.stdout.trim() });
		} else {
			report.x86[key].firstFailure = {
				exitCode: record.exitCode,
				stdout: record.stdout,
				stderr: record.stderr,
				error: record.error,
			};
			break;
		}
	}
	const text = loaddll ? `${loaddll.stdout}\n${loaddll.stderr}` : "";
	const loadedWowBox64 = /wowbox64/i.test(text);
	const loadedLibWow64Fex = /libwow64fex/i.test(text);
	// The registry key alone is not evidence: Hangover's wow64.dll can load a
	// different emulator than the key names. Require the DLL the phase asked
	// for in +loaddll, not just the correct program output.
	const emulatorLoaded = key === "fex" ? loadedLibWow64Fex && !loadedWowBox64 : loadedWowBox64;
	const outputOk = samples.length === runsCount;
	const result = {
		dll,
		registryConfigured: configured,
		outputOk,
		emulatorLoaded,
		ok: outputOk && emulatorLoaded,
		runsCompleted: samples.length,
		loadedWowBox64,
		loadedLibWow64Fex,
		loadedArm64ecFex: /libarm64ecfex/i.test(text),
		fexBanner: /starting FEX[^\n]*/i.exec(text)?.[0],
		box64Banner: /WowBox64[^\n]*/i.exec(text)?.[0],
		startupMs: samples.map((sample) => sample.ms),
		output: samples[0]?.stdout,
		loaddllTail: truncate(text, 4000),
	};
	if (!emulatorLoaded && outputOk) {
		result.selectionBlocker =
			`${dll} was written to ${WOW64_KEY}, but +loaddll shows ` +
			`${loadedLibWow64Fex ? "libwow64fex.dll" : loadedWowBox64 ? "wowbox64.dll" : "no i386 emulator"}; ` +
			`${report.hangover.wow64dllHardcodes ?? "wow64.dll contents unknown"}`;
	}
	if (samples.length) result.startupStats = statistics(result.startupMs);
	report.x86[key] = { ...report.x86[key], ...result };
	console.log(
		`  ${dll}: ok=${result.ok} output=${outputOk} runs=${samples.length}/${runsCount}` +
			(result.startupStats ? ` median=${result.startupStats.median} ms` : "") +
			` fex=${loadedLibWow64Fex} box64=${loadedWowBox64}`,
	);
	if (!result.ok) {
		await run(`wineserver -k after ${key}`, "wineserver", ["-k"], { user: "user", env: wineEnv() });
	}
	return result;
}

async function captureFailure() {
	const env = wineEnv();
	const [df, prefix, reg, procs, dlls] = await Promise.all([
		run("df after x86 failure", "df", ["-h", "/", "/data"], { user: "user", env }),
		run("prefix size after x86 failure", "du", ["-sh", prefixPath], { user: "user", env }),
		run("Wow64 key after x86 failure", "wine", ["reg", "query", WOW64_KEY, "/ve"], {
			user: "user",
			env,
			timeout: 60_000,
		}),
		run("wineserver processes after x86 failure", "sh", [
			"-c",
			"ps -eo pid,comm,args | grep -E 'wine|box64|xtajit|wow' | grep -v grep || true",
		]),
		run("installed wow64 dlls", "sh", [
			"-c",
			"ls -l /usr/lib/wine/aarch64-windows/{wowbox64,libwow64fex,xtajit,xtajit64}.dll 2>&1 || true",
		]),
	]);
	report.x86.failureCapture = {
		disk: df.stdout.trim(),
		prefix: prefix.stdout.trim(),
		registry: reg.stdout.trim(),
		processes: procs.stdout.trim(),
		dlls: dlls.stdout.trim(),
	};
}

async function winePhase() {
	console.log("\nPhase 3 — Hangover Wine prefix");
	const version = await run("wine --version", "wine", ["--version"], { env: { WINEDEBUG: "-all" } });
	report.hangover.version = (version.stdout || version.stderr).trim();
	if (version.exitCode !== 0) throw new GateBlocked(`wine --version failed (exit ${version.exitCode})`);
	console.log(`  ${report.hangover.version}`);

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
		const df = await run("disk after wineboot", "df", ["-h", "/", "/data"]);
		const prefixSize = await run("prefix size after wineboot", "du", ["-sh", prefixPath]);
		report.hangover.afterWineboot = { disk: df.stdout.trim(), prefix: prefixSize.stdout.trim() };
		throw new GateBlocked(`Hangover wineboot -u failed (exit ${wineboot.exitCode}): ${wineboot.stderr.slice(-2000)}`);
	}
	}
	const size = await run("prefix size", "du", ["-sh", prefixPath]);
	report.hangover.prefixSize = size.stdout.trim();
	const defaultKey = await run("query default Wow64\\x86", "wine", ["reg", "query", WOW64_KEY, "/ve"], {
		user: "user",
		env: wineEnv(),
		timeout: 60_000,
	});
	report.hangover.defaultWow64 = defaultKey.stdout.trim();

	const measure = async (phase, exe, needle, oneLoaddll = false) => {
		const samples = [];
		let loaddll;
		for (let index = 0; index < runs; index++) {
			const record = await run(`wine ${exe} #${index + 1}`, "wine", [`/home/user/${exe}`], {
				user: "user",
				env: wineEnv(oneLoaddll && index === 0 ? { WINEDEBUG: "+loaddll" } : {}),
				timeout: Math.max(LIMIT_MS * 2, 240_000),
			});
			if (index === 0) loaddll = record;
			assertContains(record, needle, phase);
			samples.push({ ms: record.ms, stdout: record.stdout.trim(), exitCode: record.exitCode });
		}
		return { samples, loaddll };
	};

	const native = await measure("native", "arm64-42.exe", "ARM-42");
	report.native.startupMs = native.samples.map((sample) => sample.ms);
	report.native.startupStats = statistics(report.native.startupMs);
	report.native.output = native.samples[0]?.stdout;
	report.native.ok = true;
	console.log(`ARM-42 seen ${native.samples.length} times; median ${report.native.startupStats.median} ms`);

	const x64 = await measure("x64", "x64-42.exe", "X64-42", true);
	const x64Text = `${x64.loaddll?.stdout}\n${x64.loaddll?.stderr}`;
	report.x64.startupMs = x64.samples.map((sample) => sample.ms);
	report.x64.startupStats = statistics(report.x64.startupMs);
	report.x64.output = x64.samples[0]?.stdout;
	report.x64.ok = true;
	report.x64.loadedArm64ecFex = /libarm64ecfex/i.test(x64Text);
	report.x64.fexBanner = /starting FEX[^\n]*/i.exec(x64Text)?.[0];
	report.x64.ratioVsNative = round1(report.x64.startupStats.median / report.native.startupStats.median);
	console.log(`X64-42 seen ${x64.samples.length} times; median ${report.x64.startupStats.median} ms`);

	await probeDefault();
	await measureEmulator("fex", LIBWOW64FEX, runs);
	await measureEmulator("box64", WOWBOX64, runs);
	if (!report.x86.fex.ok && !report.x86.box64.ok) await captureFailure();
	return { nativeOk: true, x64Ok: true };
}

function round1(value) {
	return Math.round(value * 10) / 10;
}

function finishComparison() {
	const nativeMedian = report.native.startupStats?.median;
	const x64Median = report.x64.startupStats?.median;
	const pick = (key) => report.x86[key]?.startupStats?.median;
	report.x86.ok = Boolean(report.x86.fex.ok || report.x86.box64.ok);
	report.x86.winningPath = report.x86.fex.ok ? "fex" : report.x86.box64.ok ? "box64" : undefined;
	report.x86.blockers = ["fex", "box64"]
		.filter((key) => !report.x86[key].ok && report.x86[key].selectionBlocker)
		.map((key) => ({ path: key, blocker: report.x86[key].selectionBlocker }));
	report.comparison = {
		box64WineMedianMs: BOX64_BASELINE_MS,
		box64Source: "experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json",
		nativeMedianMs: nativeMedian,
		x64MedianMs: x64Median,
		x86DefaultOk: report.x86.defaultProbe.ok,
		x86FexMedianMs: pick("fex"),
		x86Box64MedianMs: pick("box64"),
		x64RatioVsNative: nativeMedian && x64Median ? round1(x64Median / nativeMedian) : undefined,
		x86FexRatioVsNative: nativeMedian && pick("fex") ? round1(pick("fex") / nativeMedian) : undefined,
		x86Box64RatioVsNative: nativeMedian && pick("box64") ? round1(pick("box64") / nativeMedian) : undefined,
	};
}

async function persistencePhase() {
	console.log("\nPhase 6 — persistence across reboot");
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
		"hangover-libwow64fex",
		"hangover-wowbox64",
	]);
	report.persistence.versions = versions.stdout.trim();
	const native = await run("wine arm64-42 after reboot", "wine", ["/home/user/arm64-42.exe"], {
		user: "user",
		env: wineEnv(),
		timeout: 240_000,
	});
	assertContains(native, "ARM-42", "persistence native");
	const x64 = await run("wine x64-42 after reboot", "wine", ["/home/user/x64-42.exe"], {
		user: "user",
		env: wineEnv(),
		timeout: 240_000,
	});
	assertContains(x64, "X64-42", "persistence x64");
	report.persistence.arm64Ms = native.ms;
	report.persistence.x64Ms = x64.ms;
	// Re-select the 32-bit emulator: registry changes survive, but Wine still
	// needs the key verified after boot.
	const path = report.x86.winningPath === "fex" ? LIBWOW64FEX : WOWBOX64;
	await setWow64(path);
	const x86 = await run(`wine x86-32 after reboot (${path})`, "wine", ["/home/user/x86-32.exe"], {
		user: "user",
		env: wineEnv(),
		timeout: 300_000,
	});
	report.persistence.x86Ms = x86.ms;
	report.persistence.x86Dll = path;
	report.persistence.x86ExitCode = x86.exitCode;
	report.persistence.x86Stdout = x86.stdout.trim();
	const x86Ok = x86.exitCode === 0 && `${x86.stdout}\n${x86.stderr}`.includes("X86-32");
	report.persistence.x86Ok = x86Ok;
	report.persistence.ok = x86Ok;
	if (!x86Ok) {
		report.persistence.x86Stderr = x86.stderr;
		throw new GateBlocked(
			`32-bit fixture failed after reboot through ${path} (exit ${x86.exitCode}): ${x86.stderr.slice(-2000)}`,
		);
	}
	console.log(`after reboot: ARM-42 ${native.ms} ms, X64-42 ${x64.ms} ms, X86-32 ${x86.ms} ms`);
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
		await installFixtures();
		await winePhase();
		finishComparison();
		// Passing needs a measured 32-bit path whose +loaddll evidence names the
		// emulator that phase selected; output alone is not enough.
		report.gate = report.x86.ok ? "passed" : "blocked";
		if (report.gate === "passed" && reboot) await persistencePhase();
	} catch (error) {
		report.error = String(error?.message ?? error);
		report.gate = error instanceof GateBlocked ? "blocked" : "failed";
		console.error(`\n${report.gate.toUpperCase()}: ${report.error}`);
	} finally {
		await shutdown().catch(() => undefined);
		const reportFile =
			jsonPath ||
			join(resultsDir, `${report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-wine32.json`);
		await writeFile(reportFile, JSON.stringify(report, null, "\t") + "\n");
		console.log(`\nreport: ${reportFile}`);
	}
	process.exitCode = report.gate === "passed" ? 0 : 1;
}

await main();
