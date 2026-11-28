#!/usr/bin/env node
/**
 * Reproducible browser benchmark for WebMachine.
 *
 *   node tests/bench/boot.mjs [--runs 3] [--mem 256] [--jit 1] [--cpus 1]
 *                              [--distro auto|none|URL] [--url http://host:port]
 *
 * Measures, per fresh page: page -> running latency, SDK boot latency, wasm
 * compile time, guest RAM, and a deterministic shell loop (a real workload,
 * with its result checked). Writes bench/results/<timestamp>.json and prints
 * a summary. No result is hardcoded; a failed workload fails the run.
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
const mem = Number(option("mem", 256));
const jit = option("jit", "1") !== "0";
const cpus = Number(option("cpus", 1));
const requestedDistro = option("distro", "auto");
const externalUrl = option("url", "");
const port = 4174;
const baseURL = externalUrl || `http://127.0.0.1:${port}`;
const alpinePath = join(root, "apps/web/public/distros/alpine.erofs");

const distro =
	requestedDistro === "none"
		? undefined
		: requestedDistro === "auto"
			? existsSync(alpinePath) ? "/distros/alpine.erofs" : undefined
			: requestedDistro;

const LOOP = Number(option("loop", 20_000));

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
			// still starting
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new Error(`dev server did not start at ${url}`);
}

const server = externalUrl
	? undefined
	: spawn(
			"pnpm",
			["--filter", "@wirtualize/webmachine-web", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{ cwd: root, stdio: "ignore", detached: true },
		);

let browser;
const results = [];

try {
	await waitForServer(baseURL);
	browser = await chromium.launch();
	const browserVersion = browser.version();
	const query = new URLSearchParams({
		mem: String(mem),
		jit: jit ? "1" : "0",
		cpus: String(cpus),
		persist: "0",
		distro: distro ?? "none",
	});

	for (let run = 0; run < runs; run++) {
		const page = await browser.newPage();
		const errors = [];
		page.on("pageerror", (error) => errors.push(error.message));
		const startedAt = Date.now();
		await page.goto(`${baseURL}/?${query}`, { waitUntil: "domcontentloaded" });
		await page.waitForFunction(() => window.__webmachine?.machine?.state === "running", undefined, { timeout: 120_000 });
		const wallToRunning = Date.now() - startedAt;

		const sampled = await page.evaluate(async (loop) => {
			const machine = window.__webmachine.machine;
			const timings = window.__wmTimings ?? {};
			const execStarted = performance.now();
			const result = await machine.exec("sh", [
				"-c",
				`i=0; while [ $i -lt ${loop} ]; do i=$((i+1)); done; echo $i`,
			]);
			const execMs = performance.now() - execStarted;
			return {
				bootMs: timings.running !== undefined && timings.bootStart !== undefined ? timings.running - timings.bootStart : null,
				navigationToRunningMs: performance.now(),
				execMs,
				result: result.stdout.trim(),
				exitCode: result.exitCode,
				memoryMiB: machine.memoryMiB,
				stats: machine.stats(),
			};
		}, LOOP);

		if (sampled.result !== String(LOOP)) throw new Error(`workload produced ${sampled.result}, expected ${LOOP}`);
		if (sampled.exitCode !== 0) throw new Error(`workload exited ${sampled.exitCode}`);
		if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`);

		results.push({
			run: run + 1,
			wallToRunningMs: wallToRunning,
			...sampled,
			loop: LOOP,
		});
		await page.close();
	}
} finally {
	await browser?.close().catch(() => undefined);
	if (server) {
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch {
			// already gone
		}
	}
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

const report = {
	timestamp: new Date().toISOString(),
	git: { commit: git(["rev-parse", "HEAD"]), branch: git(["rev-parse", "--abbrev-ref", "HEAD"]), dirty: git(["status", "--porcelain"]) !== "" },
	environment: {
		browser: browser?.version?.() ?? "unknown",
		platform: process.platform,
		arch: process.arch,
		node: process.version,
	},
	config: { runs, memoryMiB: mem, jit, cpus, distro: distro ?? "base-shell", loop: LOOP },
	results,
	summary: {
		medianBootMs: median(results.map((result) => result.bootMs)),
		medianWallToRunningMs: median(results.map((result) => result.wallToRunningMs)),
		medianExecMs: median(results.map((result) => result.execMs)),
		iterationsPerSecond: Math.round(LOOP / (median(results.map((result) => result.execMs)) / 1000)),
	},
};

const dir = join(root, "bench/results");
await mkdir(dir, { recursive: true });
const stamp = report.timestamp.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
const file = join(dir, `${stamp}-${jit ? "jit" : "interp"}-${cpus}cpu-${distro ? "alpine" : "base"}.json`);
await writeFile(file, JSON.stringify(report, null, "\t") + "\n");

console.log(`\nWebMachine benchmark — ${jit ? "JIT" : "interpreter"} — ${cpus} CPU — ${distro ? "Alpine" : "base shell"}`);
for (const result of results) {
	console.log(
		`  run ${result.run}: boot ${result.bootMs?.toFixed(0)} ms · page→running ${result.wallToRunningMs} ms · ${result.loop} iters ${result.execMs.toFixed(1)} ms · ${result.memoryMiB} MiB`,
	);
}
console.log(`  median: boot ${report.summary.medianBootMs?.toFixed(0)} ms · exec ${report.summary.medianExecMs.toFixed(1)} ms · ${report.summary.iterationsPerSecond} iters/s`);
console.log(`  results: ${file}`);
