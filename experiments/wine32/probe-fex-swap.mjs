#!/usr/bin/env node
/**
 * Optional probe: does Hangover's shipped libwow64fex.dll work as the i386
 * WoW64 CPU DLL when substituted for the hardcoded wowbox64.dll?
 *
 *   node experiments/wine32/probe-fex-swap.mjs [--runs 3] [--json FILE]
 *
 * Requires a data disk prepared by experiments/wine32/run.mjs (packages,
 * prefix and /home/user/x86-32.exe). The probe backs up wowbox64.dll, copies
 * libwow64fex.dll over it, runs the i386 fixture with WINEDEBUG=+loaddll,
 * restores the original DLL and verifies its hash. This is a controlled
 * substitution, not the stock Hangover configuration; the gate report keeps
 * the stock result separate.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { cpus, platform, release } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSupport, createKernel, FileDisk } from "unkernel";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const runs = Number(option("runs", 3));
const memoryMiB = Number(option("mem", 4096));
const distroPath = join(root, "apps/web/public/distros/debian.erofs");
const dataPath = join(root, "experiments/wine32/.cache/data.img");
const resultsDir = join(root, "experiments/wine32/results");
const prefixPath = "/home/user/.wine-hangover";
const installDir = "/usr/lib/wine/aarch64-windows";
const box64Dll = `${installDir}/wowbox64.dll`;
const fexDll = `${installDir}/libwow64fex.dll`;
const backupDll = `${installDir}/wowbox64.dll.box64-original`;

const report = {
	schema: 1,
	timestamp: new Date().toISOString(),
	kind: "fex-swap-probe",
	gate: "failed",
	config: { runs, memoryMiB, prefixPath, substitution: `${fexDll} -> ${box64Dll}` },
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
	commands: [],
};

try {
	report.git = {
		commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
		branch: execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
	};
} catch {
	report.git = {};
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const env = {
	WINEPREFIX: prefixPath,
	WINEDEBUG: "-all",
	WINEDLLOVERRIDES: "mscoree,mshtml=",
	XDG_RUNTIME_DIR: "/tmp",
};

function truncate(text, limit = 6000) {
	if (!text) return "";
	const value = String(text).replaceAll("\r\n", "\n");
	return value.length > limit ? `…[${value.length - limit} chars omitted]\n${value.slice(-limit)}` : value;
}

let vm;
let disk;
async function run(label, file, argv, options = {}) {
	const started = performance.now();
	const record = { label, command: [file, ...argv].join(" "), ms: 0, exitCode: null, stdout: "", stderr: "" };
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
	}
	record.ms = Math.round(performance.now() - started);
	report.commands.push(record);
	console.log(`  ${label}: exit=${record.exitCode} ${record.ms} ms${record.error ? ` ${record.error}` : ""}`);
	return record;
}

async function waitReady() {
	for (let attempt = 0; attempt < 120; attempt++) {
		try {
			if ((await vm.exec("true", [])).exitCode === 0) return;
		} catch {
			// kwtty not up yet
		}
		await sleep(250);
	}
	throw new Error("guest did not become ready within 30 s");
}

function sha256(text) {
	return createHash("sha256").update(text).digest("hex");
}

async function restore() {
	const restore = await run("restore wowbox64.dll", "sudo", [
		"sh",
		"-c",
		`rm -f ${box64Dll} && mv ${backupDll} ${box64Dll}`,
	]);
	report.restore = { exitCode: restore.exitCode, stderr: restore.stderr };
	const hash = await run("hash restored wowbox64.dll", "sha256sum", [box64Dll]);
	report.restore.sha256 = hash.stdout.trim().split(/\s+/)[0];
	report.restore.expectedSha256 = report.originalBox64Sha256;
	report.restore.ok = report.restore.sha256 === report.originalBox64Sha256;
	const sync = await run("sync after restore", "sync", []);
	report.restore.synced = sync.exitCode === 0;
	console.log(`  restore ok=${report.restore.ok}`);
}

try {
	disk = new FileDisk(dataPath);
	vm = await createKernel({
		distro: distroPath,
		disks: [disk],
		memoryMiB,
		display: false,
		jit: true,
		net: { kind: "net", backend: { kind: "direct" } },
	});
	await waitReady();
	const identity = await run("guest identity", "sh", ["-c", "uname -m; head -1 /etc/os-release"]);
	report.guest = identity.stdout.trim();

	// Recover from an interrupted earlier probe before touching anything.
	await run("recover interrupted substitution", "sudo", [
		"sh",
		"-c",
		`if [ -f ${backupDll} ]; then rm -f ${box64Dll}; mv ${backupDll} ${box64Dll}; fi`,
	]);
	const original = await run("original dll hash", "sha256sum", [box64Dll, fexDll]);
	report.originalBox64Sha256 = original.stdout.split("\n")[0]?.split(/\s+/)[0];
	report.fexSha256 = original.stdout.split("\n")[1]?.split(/\s+/)[0];
	const prep = await run("back up box64 and install fex under its name", "sudo", [
		"sh",
		"-c",
		`mv ${box64Dll} ${backupDll} && cp ${fexDll} ${box64Dll}`,
	]);
	if (prep.exitCode !== 0) throw new Error(`could not substitute DLLs: ${prep.stderr}`);
	report.substitutedSha256 = (await run("substituted dll hash", "sha256sum", [box64Dll])).stdout
		.trim()
		.split(/\s+/)[0];
	await run("wineserver -k after substitution", "wineserver", ["-k"], { user: "user", env });
	await sleep(2000);

	const samples = [];
	for (let index = 0; index < runs; index++) {
		const record = await run(`wine x86-32 fex-swap #${index + 1}`, "wine", ["/home/user/x86-32.exe"], {
			user: "user",
			env: index === 0 ? { ...env, WINEDEBUG: "+loaddll" } : env,
			timeout: 300_000,
		});
		const raw = `${record.stdout}\n${record.stderr}`;
		const filtered = raw
			.split("\n")
			.filter((line) =>
				/libwow64fex|wowbox64|starting FEX|WowBox64|err:|Unhandled|wine: |c0000|terminated|page fault/i.test(
					line,
				),
			)
			.join("\n");
		if (index === 0) {
			report.firstRun = {
				exitCode: record.exitCode,
				stdout: record.stdout,
				evidence: truncate(filtered, 6000),
				loadedBox64: /wowbox64/i.test(raw),
				loadedLibWow64Fex: /libwow64fex/i.test(raw),
				fexBanner: /starting FEX[^\n]*/i.exec(raw)?.[0],
				box64Banner: /WowBox64[^\n]*/i.exec(raw)?.[0],
			};
		}
		const ok = record.exitCode === 0 && raw.includes("X86-32");
		if (!ok) {
			report.failure = { exitCode: record.exitCode, output: record.stdout, evidence: truncate(filtered, 6000) };
			break;
		}
		const loadedFex = /libwow64fex/i.test(raw);
		samples.push({ ms: record.ms, loadedFex });
	}
	report.startupMs = samples.map((sample) => sample.ms);
	report.allLoadedFex = samples.length > 0 && samples.every((sample) => sample.loadedFex);
	report.ok = samples.length === runs &&
		report.allLoadedFex &&
		report.firstRun.loadedLibWow64Fex &&
		!report.firstRun.loadedBox64;
	report.gate = report.ok ? "passed" : "blocked";
} catch (error) {
	report.error = String(error?.message ?? error);
	report.gate = "failed";
} finally {
	await restore().catch((error) => {
		report.restore = { ok: false, error: String(error?.message ?? error) };
	});
	try {
		await vm?.exec("sudo", ["poweroff"], { signal: AbortSignal.timeout(30_000) });
		await Promise.race([vm?.exited, sleep(15_000)]);
	} catch {
		// poweroff closes vsock
	}
	await vm?.stop().catch(() => undefined);
	disk?.close();
	await mkdir(resultsDir, { recursive: true });
	const file =
		option("json", "") ||
		join(resultsDir, `${report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z")}-fex-swap.json`);
	await writeFile(file, JSON.stringify(report, null, "\t") + "\n");
	console.log(`report: ${relative(root, file)}`);
}
process.exitCode = report.gate === "passed" ? 0 : 1;
