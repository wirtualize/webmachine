#!/usr/bin/env node
/**
 * SMP benchmark: does a second guest CPU actually run work in parallel?
 *
 *   node tests/bench/smp.mjs [--runs 3] [--loop 15000]
 *
 * Boots the same Alpine image on one CPU and on two (SMP kernel + worker),
 * runs two independent shell loops serially on one CPU and concurrently on
 * two, checks the computed results, and records the measured speedup.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const args = process.argv.slice(2);
const option = (name, fallback) => {
	const index = args.indexOf(`--${name}`);
	return index >= 0 ? args[index + 1] : fallback;
};
const runs = Number(option("runs", 3));
const loop = Number(option("loop", 15_000));
const port = 4176;
const baseURL = `http://127.0.0.1:${port}`;
const alpine = join(root, "apps/web/public/distros/alpine.erofs");
const smp = join(root, "apps/web/public/kernels/unkernel-smp.wasm");

if (!existsSync(alpine)) throw new Error("Alpine image missing; run `pnpm setup`");
if (!existsSync(smp)) throw new Error("SMP kernel missing; run `pnpm setup:smp`");

const work = (n) => `i=0; while [ $i -lt ${n} ]; do i=$((i+1)); done; echo $i`;
const serial = `${work(loop)}; ${work(loop)}`;
const parallel = `(${work(loop)}) & (${work(loop)}) & wait`;

function git(args) {
	try {
		return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
}

async function waitForServer(url, timeoutMs = 60_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url);
			if (response.ok) return;
		} catch {
			// starting
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`dev server did not start at ${url}`);
}

const server = spawn(
	"pnpm",
	["--filter", "@wirtualize/webmachine-web", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
	{ cwd: root, stdio: "ignore", detached: true },
);

let browser;
const measurements = { one: [], two: [] };

async function measure(page, command) {
	const started = performance.now();
	const result = await page.evaluate((cmd) => window.__webmachine.machine.exec("sh", ["-c", cmd]), command);
	const ms = performance.now() - started;
	const lines = result.stdout.trim().split("\n");
	if (result.exitCode !== 0 || lines.some((line) => line !== String(loop))) {
		throw new Error(`workload failed: ${JSON.stringify(result.stdout)} / ${result.exitCode}`);
	}
	return ms;
}

async function boot(page, cpus) {
	await page.goto(`${baseURL}/?cpus=${cpus}&persist=0`, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 180_000 });
	const info = await page.evaluate(() => ({
		cpus: window.__webmachine.machine.stats()?.cpus,
		bootMs: window.__wmTimings?.running !== undefined ? window.__wmTimings.running - window.__wmTimings.bootStart : null,
	}));
	if (info.cpus !== cpus) throw new Error(`requested ${cpus} CPUs, guest reports ${info.cpus}`);
	return info;
}

try {
	await waitForServer(baseURL);
	browser = await chromium.launch();

	for (let run = 0; run < runs; run++) {
		const one = await browser.newPage();
		const oneInfo = await boot(one, 1);
		const serialMs = await measure(one, serial);
		measurements.one.push({ bootMs: oneInfo.bootMs, serialMs });
		await one.close();

		const two = await browser.newPage();
		const twoInfo = await boot(two, 2);
		const parallelMs = await measure(two, parallel);
		measurements.two.push({ bootMs: twoInfo.bootMs, parallelMs });
		await two.close();
	}
} finally {
	await browser?.close().catch(() => undefined);
	try {
		process.kill(-server.pid, "SIGTERM");
	} catch {
		// gone
	}
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

const oneSerial = median(measurements.one.map((entry) => entry.serialMs));
const twoParallel = median(measurements.two.map((entry) => entry.parallelMs));
const speedup = oneSerial / twoParallel;

const report = {
	timestamp: new Date().toISOString(),
	git: { commit: git(["rev-parse", "HEAD"]), branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), dirty: git(["status", "--porcelain"]) !== "" },
	environment: { browser: browser?.version?.() ?? "unknown", platform: process.platform, arch: process.arch, node: process.version },
	config: { runs, loop, workPerRun: 2, distro: "alpine" },
	measurements,
	summary: {
		oneCpuSerialMs: oneSerial,
		twoCpuParallelMs: twoParallel,
		speedup,
		efficiency: speedup / 2,
	},
};

const dir = join(root, "bench/results");
await mkdir(dir, { recursive: true });
const stamp = report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
const file = join(dir, `${stamp}-smp.json`);
await writeFile(file, JSON.stringify(report, null, "\t") + "\n");

console.log(`\nWebMachine SMP benchmark — ${loop * 2} iterations of shell work`);
console.log(`  one CPU, serial:     ${oneSerial.toFixed(1)} ms`);
console.log(`  two CPUs, parallel:  ${twoParallel.toFixed(1)} ms`);
console.log(`  speedup:             ${speedup.toFixed(2)}× (${(report.summary.efficiency * 100).toFixed(0)}% of 2×)`);
console.log(`  results: ${file}`);
