#!/usr/bin/env node
/**
 * Wine smoke gate for Unkernel's Debian guest.
 *
 *   node experiments/wine/run.mjs [--fresh] [--mem 4096] [--runs 5]
 *                                 [--phase native|x64|both] [--json FILE]
 *
 * Boots Debian 13 (aarch64) with host networking and a persistent data disk,
 * installs Debian's arm64 `wine` package, creates a prefix and runs
 * `wine cmd /c "echo ARM-42"`. When that works it installs `wine64:amd64` and
 * `box64` and tries `box64 /usr/lib/wine/wine64 cmd /c "echo X64-42"`.
 * Finally it reboots on the same data disk and checks the packages and the
 * commands still work.
 *
 * Every expected output is asserted; the script exits non-zero if one is
 * missing. It writes a small JSON report under experiments/wine/results/.
 * No Wine, Windows or Box64 binary and no disk image is committed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
const phase = option("phase", "both");
const runs = Number(option("runs", 5));
const memoryMiB = Number(option("mem", 4096));
const distroPath = join(root, "apps/web/public/distros/debian.erofs");
const dataPath = join(root, "experiments/wine/.cache/data.img");
const resultsDir = join(root, "experiments/wine/results");
const jsonPath = option("json", "");
const nativePrefix = "/home/user/.wine-arm64";
const x64Prefix = "/home/user/.wine-x64";
const x64LimitMs = 120_000;

const report = {
	schema: 1,
	timestamp: new Date().toISOString(),
	gate: "failed",
	config: { phase, memoryMiB, runs, nativePrefix, x64Prefix, x64LimitMs },
	host: {
		node: process.version,
		platform: platform(),
		release: release(),
		arch: process.arch,
		cpu: cpus()[0]?.model ?? "unknown",
		unkernel: (await readFile(join(root, "packages/core/package.json"), "utf8").then(JSON.parse)).dependencies.unkernel,
		support: await checkSupport(),
	},
	guest: {},
	native: {},
	x64: {},
	persistence: {},
	commands: [],
};

let vm;
let disk;
let diskClosed = true;
let bootMs = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gitInfo() {
	const run = (args) => {
		try {
			return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		} catch {
			return undefined;
		}
	};
	return { commit: run(["rev-parse", "HEAD"]), branch: run(["rev-parse", "--abbrev-ref", "HEAD"]) };
}
report.git = gitInfo();

function truncate(text, limit = 6000) {
	if (!text) return "";
	const value = String(text).replaceAll("\r\n", "\n");
	return value.length > limit ? `…[${value.length - limit} chars omitted]\n${value.slice(-limit)}` : value;
}

function commandLine(file, argv, options = {}) {
	const env = options.env ? Object.entries(options.env).map(([key, value]) => `${key}=${value}`) : [];
	return [file, ...argv].join(" ");
}

async function run(label, file, argv, options = {}) {
	const started = performance.now();
	const record = {
		label,
		command: commandLine(file, argv, options),
		env: options.env ?? undefined,
		ms: 0,
		exitCode: null,
		stdout: "",
		stderr: "",
	};
	try {
		const result = await vm.exec(file, argv, {
			...(options.user ? { user: options.user } : {}),
			...(options.env ? { env: options.env } : {}),
			...(options.timeout ? { signal: AbortSignal.timeout(options.timeout) } : {}),
		});
		record.exitCode = result.exitCode;
		record.stdout = truncate(result.stdout);
		record.stderr = truncate(result.stderr);
	} catch (error) {
		record.error = String(error?.message ?? error);
		if (/ABORTED|TimeoutError/i.test(record.error)) record.timedOut = true;
	}
	record.ms = Math.round(performance.now() - started);
	report.commands.push(record);
	console.log(
		`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` error=${record.error}` : ""}`,
	);
	if (!args.includes("--verbose") && record.exitCode !== 0) {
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
	if (fresh) {
		await rm(dataPath, { force: true });
		await rm(`${dataPath}.kwsnap`, { force: true });
	}
	let info = await stat(dataPath).catch(() => undefined);
	if (!info) {
		const module = await loadKernelModule(await readFile(bundledKernelUrl));
		const template = bundledBoot(module).datadisk;
		if (!template) throw new Error("the bundled kernel has no data-disk template");
		await mkdir(dirname(dataPath), { recursive: true });
		const created = await createImageFromKwsparse(dataPath, template);
		console.log(`created data disk ${dataPath} (${created.size} bytes, ${created.blocks} blocks)`);
		report.guest.dataDisk = { path: relative(root, dataPath), ...created, created: true };
		info = await stat(dataPath);
	} else {
		report.guest.dataDisk = {
			path: relative(root, dataPath),
			size: info.size,
			allocatedBytes: info.blocks * 512,
			created: false,
		};
	}
	report.guest.dataDisk.allocatedBytes = Number(info.blocks) * 512;
}

function relative(from, to) {
	return to.slice(from.length + 1);
}

function assertContains(record, needle, phaseName) {
	const text = `${record.stdout}\n${record.stderr}`;
	if (!text.includes(needle)) {
		throw new Error(`${phaseName}: expected ${needle} in output, got exit ${record.exitCode}: ${truncate(text, 2000)}`);
	}
	if (record.exitCode !== 0) {
		throw new Error(`${phaseName}: ${needle} printed but exit code is ${record.exitCode}`);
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

async function dpkgVersions() {
	const record = await run(
		"package versions",
		"sh",
		[
			"-c",
			"dpkg-query -W -f='${Package}\\t${Version}\\t${Architecture}\\t${Installed-Size}\\n' wine wine64:arm64 wine64:amd64 libwine:arm64 libwine:amd64 box64 2>&1",
		],
	);
	return record.stdout
		.trim()
		.split("\n")
		.map((line) => line.split("\t"))
		.filter((fields) => fields.length === 4 && /^[a-z0-9][a-z0-9+.-]*$/.test(fields[0]))
		.map(([name, version, arch, sizeKiB]) => ({
			name,
			version,
			arch,
			installedMiB: Math.round((Number(sizeKiB) / 1024) * 10) / 10,
		}));
}

async function installWine() {
	const update = await run(
		"apt-get update",
		"sudo",
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update"],
		{ timeout: 600_000 },
	);
	report.native.aptUpdateMs = update.ms;
	report.native.aptUpdateExit = update.exitCode;

	const installed = await run("dpkg wine check", "dpkg-query", ["-W", "wine"]);
	if (installed.exitCode === 0) {
		report.native.install = { skipped: "already installed on the data disk", versions: await dpkgVersions() };
		return;
	}
	const install = await run(
		"apt-get install wine",
		"sudo",
		[
			"env",
			"DEBIAN_FRONTEND=noninteractive",
			"apt-get",
			"install",
			"-y",
			"--no-install-recommends",
			"wine",
		],
		{ timeout: 1_800_000 },
	);
	if (install.exitCode !== 0) throw new Error(`apt-get install wine failed (exit ${install.exitCode})`);
	report.native.install = { ms: install.ms, versions: await dpkgVersions() };
}

async function nativePhase() {
	console.log("\nPhase A — native aarch64 Wine");
	report.native.ok = false;
	await installWine();
	const loaderArch = await run("wine64 package arch", "dpkg-query", ["-W", "-f=${Architecture}", "wine64:arm64"]);
	const loaderHeader = await run(
		"wine64 loader header",
		"sh",
		["-c", "head -c 20 /usr/lib/wine/wine64 | od -An -tx1"],
	);
	report.native.loader = {
		path: "/usr/lib/wine/wine64",
		packageArch: loaderArch.stdout.trim(),
		header: loaderHeader.stdout.trim(),
	};
	if (loaderArch.stdout.trim() !== "arm64" || !/\bb7 00\b/.test(loaderHeader.stdout)) {
		throw new Error(
			`native wine64 is not the aarch64 loader (package arch ${loaderArch.stdout.trim()}, header ${loaderHeader.stdout.trim()}); recreate the data disk with --fresh`,
		);
	}
	const version = await run("wine --version", "wine", ["--version"], { env: { WINEDEBUG: "-all" } });
	report.native.version = { exitCode: version.exitCode, output: (version.stdout || version.stderr).trim(), ms: version.ms };
	if (version.exitCode !== 0) throw new Error(`wine --version failed (exit ${version.exitCode})`);

	const prefix = await run(
		"wineboot -u",
		"wineboot",
		["-u"],
		{
			user: "user",
			env: { WINEPREFIX: nativePrefix, WINEDEBUG: "-all", WINEDLLOVERRIDES: "mscoree,mshtml=", XDG_RUNTIME_DIR: "/tmp" },
			timeout: 300_000,
		},
	);
	report.native.prefix = {
		ms: prefix.ms,
		exitCode: prefix.exitCode,
		stderr: prefix.stderr,
		error: prefix.error,
	};
	if (prefix.exitCode !== 0) throw new Error(`wineboot -u failed (exit ${prefix.exitCode})`);

	const size = await run("prefix size", "du", ["-sh", nativePrefix]);
	report.native.prefixSize = size.stdout.trim();
	const df = await run("guest disk", "df", ["-h", "/", "/data"]);
	report.native.disk = df.stdout.trim();

	const env = {
		WINEPREFIX: nativePrefix,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
	};
	const samples = [];
	for (let index = 0; index < runs; index++) {
		const record = await run(`wine cmd ARM-42 #${index + 1}`, "wine", ["cmd", "/c", "echo ARM-42"], {
			user: "user",
			env,
			timeout: x64LimitMs,
		});
		assertContains(record, "ARM-42", "native");
		samples.push({ ms: record.ms, stdout: record.stdout.trim(), exitCode: record.exitCode });
	}
	report.native.startupMs = samples.map((sample) => sample.ms);
	report.native.startupStats = statistics(report.native.startupMs);
	report.native.output = samples[0]?.stdout;
	report.native.ok = true;
	console.log(`ARM-42 seen ${samples.length} times; median ${report.native.startupStats.median} ms`);
}

async function installX64() {
	const arch = await run("amd64 architecture", "dpkg", ["--print-foreign-architectures"]);
	const hasAmd64 = arch.stdout.split(/\s+/).includes("amd64");
	if (!hasAmd64) {
		const added = await run("dpkg --add-architecture amd64", "sudo", ["dpkg", "--add-architecture", "amd64"]);
		if (added.exitCode !== 0) throw new Error("dpkg --add-architecture amd64 failed");
	}
	const update = await run(
		"apt-get update (amd64)",
		"sudo",
		["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "update"],
		{ timeout: 600_000 },
	);
	report.x64.aptUpdateMs = update.ms;
	report.x64.aptUpdateExit = update.exitCode;
	if (update.exitCode !== 0) throw new Error("apt-get update after adding amd64 failed");

	const installed = await run("dpkg x64 check", "dpkg-query", ["-W", "wine64:amd64", "box64"]);
	if (installed.exitCode === 0) {
		report.x64.install = { skipped: "already installed on the data disk", versions: await dpkgVersions() };
		return;
	}
	const install = await run(
		"apt-get install wine64:amd64 box64",
		"sudo",
		[
			"env",
			"DEBIAN_FRONTEND=noninteractive",
			"apt-get",
			"install",
			"-y",
			"--no-install-recommends",
			"wine64:amd64",
			"box64",
		],
		{ timeout: 1_800_000 },
	);
	report.x64.install = { ms: install.ms, versions: await dpkgVersions() };
	if (install.exitCode !== 0) throw new Error(`apt-get install wine64:amd64 box64 failed (exit ${install.exitCode})`);
}

async function x64Phase() {
	console.log("\nPhase B — x86-64 Wine under Box64");
	report.x64.ok = false;
	await installX64();

	const box64 = await run("box64 version", "box64", ["--version"], { env: { BOX64_LOG: "0" } });
	report.x64.box64Version = (box64.stdout || box64.stderr).trim();
	if (box64.exitCode !== 0) throw new Error("box64 --version failed");

	const loaderArch = await run("wine64 amd64 package arch", "dpkg-query", ["-W", "-f=${Architecture}", "wine64:amd64"]);
	const files = await run(
		"wine64 loader",
		"sh",
		["-c", "ls -l /usr/lib/wine/wine64 /usr/lib/wine/wineserver64; head -c 20 /usr/lib/wine/wine64 | od -An -tx1"],
	);
	report.x64.loader = {
		packageArch: loaderArch.stdout.trim(),
		detail: files.stdout.trim(),
	};
	if (!/\b7f 45 4c 46\b/.test(files.stdout) || !/\b3e 00\b/.test(files.stdout)) {
		throw new Error(`/usr/lib/wine/wine64 is not an x86-64 ELF binary: ${files.stdout}`);
	}

	const env = {
		WINEPREFIX: x64Prefix,
		WINEDEBUG: "-all",
		WINEDLLOVERRIDES: "mscoree,mshtml=",
		XDG_RUNTIME_DIR: "/tmp",
		BOX64_LOG: "0",
		BOX64_NOBANNER: "1",
	};
	const version = await run("box64 wine64 --version", "box64", ["/usr/lib/wine/wine64", "--version"], {
		env,
		timeout: 180_000,
	});
	report.x64.version = { exitCode: version.exitCode, output: (version.stdout || version.stderr).trim(), ms: version.ms };
	if (version.exitCode !== 0) throw new Error(`box64 wine64 --version failed (exit ${version.exitCode})`);

	const prefix = await run(
		"box64 wineboot -u",
		"box64",
		["/usr/lib/wine/wine64", "wineboot", "-u"],
		{ user: "user", env, timeout: 600_000 },
	);
	report.x64.prefix = { ms: prefix.ms, exitCode: prefix.exitCode, stderr: prefix.stderr, error: prefix.error };
	if (prefix.exitCode !== 0) throw new Error(`box64 wineboot -u failed (exit ${prefix.exitCode})`);

	const size = await run("x64 prefix size", "du", ["-sh", x64Prefix]);
	report.x64.prefixSize = size.stdout.trim();

	const samples = [];
	for (let index = 0; index < runs; index++) {
		const record = await run(
			`box64 wine64 cmd X64-42 #${index + 1}`,
			"box64",
			["/usr/lib/wine/wine64", "cmd", "/c", "echo X64-42"],
			{ user: "user", env, timeout: Math.max(x64LimitMs * 2, 240_000) },
		);
		assertContains(record, "X64-42", "x64");
		samples.push({ ms: record.ms, stdout: record.stdout.trim(), exitCode: record.exitCode });
	}
	report.x64.startupMs = samples.map((sample) => sample.ms);
	report.x64.startupStats = statistics(report.x64.startupMs);
	report.x64.output = samples[0]?.stdout;
	report.x64.ratio = report.native.startupStats?.median
		? Math.round((report.x64.startupStats.median / report.native.startupStats.median) * 10) / 10
		: undefined;
	report.x64.exceededLimit = report.x64.startupStats.median > x64LimitMs;
	report.x64.ok = true;
	console.log(
		`X64-42 seen ${samples.length} times; median ${report.x64.startupStats.median} ms` +
			(report.x64.exceededLimit ? ` — above the ${x64LimitMs} ms gate` : ""),
	);
}

async function persistencePhase() {
	console.log("\nPhase C — persistence across reboot");
	report.persistence.ok = false;
	await run("sync", "sync", []);
	await shutdown();

	const rebootStarted = performance.now();
	await bootGuest("reboot");
	report.persistence.rebootBootMs = bootMs;
	report.persistence.rebootWallMs = Math.round(performance.now() - rebootStarted);
	const persisted = await run(
		"persisted root",
		"sh",
		["-c", "mount | grep ' / ' ; ls -d /data/distros/debian 2>&1; sudo du -sh /data/distros/debian 2>&1"],
	);
	report.persistence.distroOverlay = persisted.stdout.trim();
	const tree = await run("data tree", "sh", ["-c", "df -h /data; ls -la /data; ls -la /data/distros 2>&1"]);
	report.persistence.dataTree = tree.stdout.trim();
	const versions = await dpkgVersions();
	report.persistence.versions = versions;
	if (!versions.some((entry) => entry.name === "wine") || !versions.some((entry) => entry.name === "box64")) {
		throw new Error(`packages did not survive the reboot: ${JSON.stringify(versions)}`);
	}
	const marker = await run(
		"persisted packages",
		"sh",
		["-c", "test -x /usr/bin/wine && dpkg-query -W wine wine64:amd64 box64 >/dev/null && echo PERSIST-42"],
	);
	assertContains(marker, "PERSIST-42", "persistence");
	if (report.x64.ok) {
		const after = await run(
			"box64 wine64 cmd after reboot",
			"box64",
			["/usr/lib/wine/wine64", "cmd", "/c", "echo X64-42"],
			{
				user: "user",
				env: {
					WINEPREFIX: x64Prefix,
					WINEDEBUG: "-all",
					WINEDLLOVERRIDES: "mscoree,mshtml=",
					XDG_RUNTIME_DIR: "/tmp",
					BOX64_LOG: "0",
					BOX64_NOBANNER: "1",
				},
				timeout: 240_000,
			},
		);
		assertContains(after, "X64-42", "persistence");
		report.persistence.x64StartupMs = after.ms;
	}
	report.persistence.ok = true;
	console.log("wine and box64 are still installed after the reboot; X64-42 still runs");
}

async function main() {
	if (!["native", "x64", "both"].includes(phase)) throw new Error(`--phase must be native, x64 or both (got ${phase})`);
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
		const identity = await run(
			"guest identity",
			"sh",
			["-c", "uname -m; head -3 /etc/os-release; id; nproc; free -m | head -2"],
		);
		report.guest.identity = identity.stdout.trim();
		report.guest.bootMs = bootMs;
		if (phase !== "x64") await nativePhase();
		if (phase !== "native") {
			if (phase === "both" && !report.native.ok) throw new Error("native Phase A failed; not starting Phase B");
			await x64Phase();
		}
		if (phase === "both" && report.native.ok && report.x64.ok) await persistencePhase();
		report.gate = report.native.ok || report.x64.ok ? "passed" : "failed";
	} catch (error) {
		report.error = String(error?.message ?? error);
		report.gate = "failed";
		console.error(`\nFAILED: ${report.error}`);
	} finally {
		await shutdown().catch(() => undefined);
		const reportFile =
			jsonPath ||
			join(resultsDir, `${report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-wine-smoke.json`);
		await writeFile(reportFile, JSON.stringify(report, null, "\t") + "\n");
		console.log(`\nreport: ${reportFile}`);
	}
	process.exitCode = report.gate === "passed" ? 0 : 1;
}

await main();
