#!/usr/bin/env node
/**
 * Optional Android aarch64 userspace gate.
 *
 *   pnpm setup:android             # once: stage the gitignored bundle
 *   pnpm test:android-userspace    # boot the base shell and run bionic binaries
 *
 * This proves bionic *userspace binary* compatibility, not Android OS support:
 * the Unkernel guest is a real Linux 7.3 kernel with none of the Android
 * kernel's binder/ashmem/selinux stack, no property service, no init, zygote,
 * ART, SurfaceFlinger or package manager. See docs/research/android-arm64.md.
 *
 * The bundle is the official Termux bootstrap plus Termux's aosp-libs/
 * aosp-utils packages (Android 9 bionic linker64 + libc). It is never
 * committed. Without it the gate prints a SKIP line and exits 0.
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { WebMachine } from "../dist/index.js";
import { nodeFs } from "unkernel";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const prefix = process.env.WM_ANDROID_PREFIX
	? resolve(process.env.WM_ANDROID_PREFIX)
	: join(root, "experiments/android-arm64/.cache/prefix");
const manifestPath = join(root, "experiments/android-arm64/.cache/manifest.json");
const resultsDir = join(root, "experiments/android-arm64/results");
const writeReport = process.argv.includes("--report");

const GUEST_PREFIX = "/data/data/com.termux/files/usr";
const GUEST_SYSTEM = "/system";

function skip(message) {
	console.log(`SKIP android-userspace: ${message}`);
	console.log("  stage it with: pnpm setup:android   (downloads ~43 MB into experiments/android-arm64/.cache/)");
	process.exit(0);
}

if (!existsSync(join(prefix, "bin/bash")) || !existsSync(join(prefix, "opt/aosp/bin/linker64"))) {
	skip(`bundle not found at ${prefix}`);
}

/** Minimal ELF64 inspector: architecture, PT_INTERP and DT_NEEDED. */
function elfInfo(path) {
	const bytes = readFileSync(path);
	if (bytes.length < 64 || bytes.toString("latin1", 0, 4) !== "\x7fELF") {
		throw new Error(`${path}: not an ELF file`);
	}
	if (bytes[4] !== 2 || bytes[5] !== 1) throw new Error(`${path}: not a little-endian ELF64`);
	const machine = bytes.readUInt16LE(18);
	const phoff = Number(bytes.readBigUInt64LE(32));
	const phentsize = bytes.readUInt16LE(54);
	const phnum = bytes.readUInt16LE(56);
	const loads = [];
	let interpreter = "";
	let dynamic;
	for (let index = 0; index < phnum; index++) {
		const ph = phoff + index * phentsize;
		if (ph + 56 > bytes.length) break;
		const type = bytes.readUInt32LE(ph);
		const offset = Number(bytes.readBigUInt64LE(ph + 8));
		const vaddr = Number(bytes.readBigUInt64LE(ph + 16));
		const filesz = Number(bytes.readBigUInt64LE(ph + 32));
		if (type === 1) loads.push({ offset, vaddr, filesz });
		if (type === 3 && offset + filesz <= bytes.length) {
			interpreter = bytes.toString("utf8", offset, offset + filesz).replace(/\0.*$/, "");
		}
		if (type === 2) dynamic = { offset, filesz };
	}
	const needed = [];
	if (dynamic) {
		let strtab = 0;
		const entries = [];
		for (let at = dynamic.offset; at + 16 <= dynamic.offset + dynamic.filesz; at += 16) {
			const tag = Number(bytes.readBigInt64LE(at));
			const value = Number(bytes.readBigUInt64LE(at + 8));
			if (tag === 0) break;
			if (tag === 5) strtab = value;
			if (tag === 1) entries.push(value);
		}
		const load = loads.find((segment) => strtab >= segment.vaddr && strtab < segment.vaddr + segment.filesz);
		if (load) {
			const base = load.offset + (strtab - load.vaddr);
			for (const nameOffset of entries) {
				const start = base + nameOffset;
				const end = bytes.indexOf(0, start);
				needed.push(bytes.toString("utf8", start, end === -1 ? Math.min(bytes.length, start + 256) : end));
			}
		}
	}
	return {
		file: path.slice(root.length + 1),
		bytes: bytes.length,
		machine,
		isAarch64: machine === 183,
		interpreter,
		needed,
	};
}

const binaries = {
	bash: elfInfo(join(prefix, "bin/bash")),
	coreutils: elfInfo(join(prefix, "bin/coreutils")),
	dpkg: elfInfo(join(prefix, "bin/dpkg")),
	toybox: elfInfo(join(prefix, "opt/aosp/bin/toybox")),
	mksh: elfInfo(join(prefix, "opt/aosp/bin/sh")),
	linker64: elfInfo(join(prefix, "opt/aosp/bin/linker64")),
	libc: elfInfo(join(prefix, "opt/aosp/lib64/libc.so")),
};
for (const [name, info] of Object.entries(binaries)) {
	if (!info.isAarch64) throw new Error(`${name}: e_machine ${info.machine}, expected 183 (AArch64)`);
}
for (const name of ["bash", "coreutils", "dpkg", "toybox", "mksh"]) {
	if (binaries[name].interpreter !== "/system/bin/linker64") {
		throw new Error(`${name}: interpreter ${binaries[name].interpreter}, expected /system/bin/linker64 (bionic)`);
	}
}
if (binaries.bash.needed.includes("libc.so") === false && binaries.bash.needed.includes("libdl.so") === false) {
	throw new Error("bash: no bionic libc/libdl in DT_NEEDED");
}
if (!binaries.linker64.file.endsWith("opt/aosp/bin/linker64")) throw new Error("bundle has no bionic linker64");

const startedAt = performance.now();
const machine = await WebMachine.boot({ memoryMiB: 256, display: false });
const bootMs = performance.now() - startedAt;
const consoleAtBoot = machine.consoleText().length;
const measured = [];
let failed = false;

async function run(label, cmd, args = []) {
	const started = performance.now();
	const result = await machine.exec(cmd, args);
	measured.push({
		label,
		command: [cmd, ...args],
		exitCode: result.exitCode,
		signal: result.signal,
		stdout: result.stdout,
		stderr: result.stderr,
		ms: performance.now() - started,
	});
	return result;
}

function check(label, result, expectedCode, text, stream = "stdout") {
	const output = stream === "stderr" ? result.stderr : result.stdout;
	const ok = result.exitCode === expectedCode && output.includes(text);
	console.log(
		`${ok ? "ok  " : "FAIL"} ${label}: exit ${result.exitCode}, ${stream} ${JSON.stringify(output.trim().slice(0, 160))}`,
	);
	if (!ok) failed = true;
}

try {
	const uname = await run("kernel", "uname", ["-a"]);
	check("kernel", uname, 0, "aarch64 Linux");

	await run("mkdir", "sh", ["-c", `mkdir -p ${dirname(GUEST_PREFIX)}`]);
	await machine.kernel.mount(GUEST_PREFIX, nodeFs(prefix), { readOnly: true });
	await machine.kernel.mount(GUEST_SYSTEM, nodeFs(join(prefix, "opt/aosp")), { readOnly: true });

	const bash = await run("termux bash", `${GUEST_PREFIX}/bin/bash`, ["-c", "echo ANDROID-$((6*7))"]);
	check("termux bash marker", bash, 0, "ANDROID-42");

	const bashExit = await run("termux bash exit", `${GUEST_PREFIX}/bin/bash`, ["-c", "exit 7"]);
	check("termux bash exit status", bashExit, 7, "");

	const bashStderr = await run("termux bash stderr", `${GUEST_PREFIX}/bin/bash`, ["-c", "echo OUT-42; echo ERR-43 >&2; exit 3"]);
	check("termux bash stdout", bashStderr, 3, "OUT-42");
	check("termux bash stderr", bashStderr, 3, "ERR-43", "stderr");

	const bashWorked = await run("termux bash workload", `${GUEST_PREFIX}/bin/bash`, [
		"-c",
		"printf 'b\\na\\n' | sort | tr '\\n' ','; echo; sleep 0.05; echo SLEPT",
	]);
	check("termux bash pipeline/sleep", bashWorked, 0, "a,b,\nSLEPT");

	const coreutils = await run("termux coreutils", `${GUEST_PREFIX}/bin/coreutils`, ["--version"]);
	check("termux coreutils", coreutils, 0, "coreutils (GNU coreutils)");

	const dpkg = await run("termux dpkg", `${GUEST_PREFIX}/bin/dpkg`, ["--print-architecture"]);
	check("termux dpkg", dpkg, 0, "aarch64");

	const toybox = await run("aosp toybox", `${GUEST_SYSTEM}/bin/toybox`, ["echo", "TOYBOX-42"]);
	check("aosp toybox marker", toybox, 0, "TOYBOX-42");

	const toyboxUname = await run("aosp toybox uname", `${GUEST_SYSTEM}/bin/toybox`, ["uname", "-a"]);
	check("aosp toybox uname", toyboxUname, 0, "aarch64");

	const mksh = await run("aosp mksh", `${GUEST_SYSTEM}/bin/sh`, ["-c", "echo MKSH-44"]);
	check("aosp mksh marker", mksh, 0, "MKSH-44");

	const dmesg = await run("aosp toybox dmesg", `${GUEST_SYSTEM}/bin/toybox`, ["dmesg"]);
	check("aosp toybox dmesg", dmesg, 0, "Linux version");

	// Boundary evidence, not a pass claim: Android services are absent.
	const setprop = await run("android property service", `${GUEST_SYSTEM}/bin/toybox`, ["setprop", "wm.test", "42"]);
	const am = await run("android activity manager", `${GUEST_PREFIX}/bin/am`, ["start", "-n", "com.android.settings/.Settings"]);
	const linkerDirect = await run("bionic linker direct", `${GUEST_SYSTEM}/bin/linker64`, ["--list", `${GUEST_SYSTEM}/bin/toybox`]);

	const consoleTail = machine.consoleText().slice(consoleAtBoot).trim();
	const totalMs = performance.now() - startedAt;
	console.log(`\nkernel: ${uname.stdout.trim()}`);
	console.log(`bootstrap: ${prefix}`);
	console.log(`boot ${bootMs.toFixed(0)} ms · mounts+exec ${(totalMs - bootMs).toFixed(0)} ms · total ${totalMs.toFixed(0)} ms`);
	console.log(`boundary: setprop exit ${setprop.exitCode} (${setprop.stderr.trim().split("\n").pop()}); am exit ${am.exitCode}`);
	console.log(`bionic linker64 invoked directly: exit ${linkerDirect.exitCode}, ${JSON.stringify(linkerDirect.stdout.trim())}`);
	if (consoleTail) console.log(`guest console additions: ${JSON.stringify(consoleTail.slice(-500))}`);

	const report = {
		schema: 1,
		gate: failed ? "failed" : "passed",
		timestamp: new Date().toISOString(),
		commit: process.env.WM_COMMIT ?? null,
		host: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			unkernel: JSON.parse(readFileSync(join(root, "packages/core/package.json"), "utf8")).dependencies.unkernel,
		},
		bundle: {
			prefix: prefix.slice(root.length + 1),
			manifest: existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : null,
			binaries,
		},
		guest: {
			kernel: uname.stdout.trim(),
			memoryMiB: machine.memoryMiB,
			mounts: {
				[GUEST_PREFIX]: "9p ro",
				[GUEST_SYSTEM]: "9p ro",
			},
			consoleTail,
		},
		timings: { bootMs, totalMs },
		commands: measured,
		boundary: {
			setprop: { exitCode: setprop.exitCode, stderr: setprop.stderr },
			am: { exitCode: am.exitCode, stderr: am.stderr },
			linkerDirect: { exitCode: linkerDirect.exitCode, stdout: linkerDirect.stdout, stderr: linkerDirect.stderr },
		},
	};

	if (writeReport) {
		mkdirSync(resultsDir, { recursive: true });
		const stamp = report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
		const file = join(resultsDir, `${stamp}-android-userspace.json`);
		writeFileSync(file, JSON.stringify(report, null, "\t") + "\n");
		writeFileSync(join(resultsDir, "latest.json"), JSON.stringify(report, null, "\t") + "\n");
		console.log(`report: ${file.slice(root.length + 1)}`);
	}
	if (failed) process.exitCode = 1;
} finally {
	await machine.stop().catch(() => undefined);
}
