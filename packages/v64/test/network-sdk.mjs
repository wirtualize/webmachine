#!/usr/bin/env node
// Real v64 guest networking proof: an Alpine x86_64 live ISO boots with an
// Intel e1000 NIC attached, DHCPs v64's Wisp adapter address, reads the
// kernel's own address/route/DNS state and fetches HTTP content through the
// Wisp relay.
//
//   pnpm build && pnpm test:v64-network
//
// The gate starts its own wisp-js-server on an isolated loopback port, so it
// needs no external relay and never touches a shared one. The relay's default
// egress policy blocks loopback and private destinations; this proof reaches
// the public internet, which is what the browser can authorize from a Wisp
// stream.
//
// Requires the staged v64 cache (`pnpm setup:v64`): the pinned build, the
// Alpine ISO and `build/v86-e1000.js`. Without it the gate prints SKIP and
// exits 0, like the Playwright gates that skip on missing media.
//
// Evidence is written to packages/v64/results/network.json, network-canvas.png,
// network-page.png and network-serial.txt.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../..");
const RESULT_DIR = path.join(PACKAGE_ROOT, "results");
const RESULT_JSON = path.join(RESULT_DIR, "network.json");
const CANVAS_PNG = path.join(RESULT_DIR, "network-canvas.png");
const PAGE_PNG = path.join(RESULT_DIR, "network-page.png");
const SERIAL_LOG = path.join(RESULT_DIR, "network-serial.txt");

const CACHE = path.join(REPO_ROOT, "experiments/v64/.cache");
const ARTIFACTS = path.join(CACHE, "artifacts.json");
const E1000 = path.join(CACHE, "v64/build/v86-e1000.js");
const DIST_INDEX = path.join(PACKAGE_ROOT, "dist/index.js");
const WISP_BIN = path.join(REPO_ROOT, "node_modules/.bin/wisp-js-server");

const EXPECTED_ADDRESS = "192.168.86.100";
const EXPECTED_ROUTER = "192.168.86.1";
const EXPECTED_HTTP = "Example Domain";

function envInt(name, fallback) {
	const value = process.env[name];
	if (value === undefined || value === "") return fallback;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
	return Math.round(parsed);
}

const BOOT_TIMEOUT_MS = envInt("V64_BOOT_TIMEOUT_MS", 300_000);
const NETWORK_TIMEOUT_MS = envInt("V64_NETWORK_TIMEOUT_MS", 90_000);
const PAGE_TIMEOUT_MS = BOOT_TIMEOUT_MS + 60_000;

function log(message) {
	console.log("[v64-network] " + message);
}

function tail(text, length = 4000) {
	return text.length > length ? text.slice(-length) : text;
}

function missingAssets() {
	if (!fs.existsSync(ARTIFACTS)) return `${path.relative(REPO_ROOT, ARTIFACTS)} is absent`;
	let artifacts;
	try {
		artifacts = JSON.parse(fs.readFileSync(ARTIFACTS, "utf8"));
	} catch (error) {
		return `${path.relative(REPO_ROOT, ARTIFACTS)} is not valid JSON (${error.message})`;
	}
	if (!artifacts?.iso?.name || !artifacts.iso.size) return "artifacts.json has no ISO record";
	const iso = path.join(CACHE, "images", artifacts.iso.name);
	if (!fs.existsSync(iso)) return `${path.relative(REPO_ROOT, iso)} is absent`;
	if (!fs.existsSync(E1000)) return `${path.relative(REPO_ROOT, E1000)} is absent`;
	if (!fs.existsSync(WISP_BIN)) return `${path.relative(REPO_ROOT, WISP_BIN)} is absent (run pnpm install)`;
	if (!fs.existsSync(DIST_INDEX)) return `${path.relative(REPO_ROOT, DIST_INDEX)} is absent (run pnpm build)`;
	return null;
}

async function freePort() {
	const server = net.createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function waitForRelay(url, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url, { cache: "no-store" });
			await response.body?.cancel().catch(() => undefined);
			if (response.status < 500) return;
		} catch {
			// Not listening yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`wisp relay did not answer at ${url} within ${timeoutMs} ms`);
}

async function startRelay() {
	const port = await freePort();
	const child = spawn(WISP_BIN, ["-P", String(port), "-L", "NONE"], {
		cwd: REPO_ROOT,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk; });
	child.stderr.on("data", (chunk) => { output += chunk; });
	const url = `http://127.0.0.1:${port}/`;
	try {
		await waitForRelay(url, 15_000);
	} catch (error) {
		child.kill("SIGKILL");
		throw new Error(`${error.message}\nwisp output:\n${tail(output, 2000)}`);
	}
	return {
		port,
		child,
		output: () => output,
		stop: async () => {
			if (child.exitCode !== null) return;
			child.kill("SIGTERM");
			await new Promise((resolve) => {
				const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000);
				child.once("exit", () => { clearTimeout(timer); resolve(); });
			});
		},
	};
}

/** Poll one guest command until its output contains a needle. */
async function pollExec(page, file, args, needle, timeoutMs, label) {
	const started = Date.now();
	let last = null;
	while (Date.now() - started < timeoutMs) {
		last = await page.evaluate(
			({ file, args }) => window.machine.exec(file, args, { timeoutMs: 60_000 }),
			{ file, args },
		);
		if (last.stdout.includes(needle)) return { result: last, elapsedMs: Date.now() - started };
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(
		`${label} did not contain ${JSON.stringify(needle)} within ${timeoutMs} ms; ` +
			`last output:\n${tail(last?.stdout ?? "", 1500)}`,
	);
}

const result = {
	schema: 1,
	proof: "v64-network-wisp-e1000",
	started_at: new Date().toISOString(),
	finished_at: null,
	gate: "failed",
	failure: null,
	relay: null,
	page: null,
	browser: null,
	options: {
		network: "wisp",
		net_device: { type: "e1000", relay_url: "wisp://127.0.0.1:<port>", plugin_path: "blob: (verified v86-e1000.js)" },
	},
	measurements: {},
	guest: {},
	serial: {},
	screenshots: {
		canvas: path.relative(REPO_ROOT, CANVAS_PNG),
		page: path.relative(REPO_ROOT, PAGE_PNG),
		serial_log: path.relative(REPO_ROOT, SERIAL_LOG),
	},
};

async function main() {
	const missing = missingAssets();
	if (missing) {
		log(`SKIP: ${missing}`);
		log("stage the pinned build and ISO with `pnpm setup:v64` (and `pnpm setup:v64-demo` for the lab pages)");
		return false;
	}

	fs.mkdirSync(RESULT_DIR, { recursive: true });
	const relay = await startRelay();
	const wispUrl = `wisp://127.0.0.1:${relay.port}/`;
	result.relay = { url: wispUrl, command: `wisp-js-server -P ${relay.port} -L NONE` };
	log(`wisp relay ${wispUrl} (loopback WebSocket, public-only egress)`);

	const { startV64HarnessServer } = await import("../harness/server.mjs");
	const running = await startV64HarnessServer();
	result.page = running.url + "/";
	log(`serving ${running.url}/ (ISO ${running.artifacts.iso.size} bytes)`);

	const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
	result.browser = { version: browser.version() };
	const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
	const pageErrors = [];
	const consoleErrors = [];
	page.on("pageerror", (error) => pageErrors.push(String(error)));
	page.on("console", (message) => {
		if (message.type() === "error") consoleErrors.push(message.text());
	});

	let serial = "";
	const readSerial = async () => {
		serial = await page.evaluate(() => (window.machine ? window.machine.getSerial() : "")).catch(() => serial);
		return serial;
	};

	try {
		const target = `${running.url}/?net=wisp&wisp=${encodeURIComponent(wispUrl)}`;
		log("booting the Alpine x86_64 ISO with e1000 + Wisp…");
		await page.goto(target, { waitUntil: "domcontentloaded" });
		result.browser.user_agent = await page.evaluate(() => navigator.userAgent);
		const bootStarted = Date.now();
		await page.waitForFunction(
			() => (window.machine && window.machine.state === "running") || window.__v64Error,
			undefined,
			{ timeout: PAGE_TIMEOUT_MS },
		).catch(async (error) => {
			await readSerial();
			throw new Error(
				`${error.message}\npage errors: ${pageErrors.join("; ")}\nserial tail:\n${tail(serial, 2000)}\n` +
					`wisp output:\n${tail(relay.output(), 1000)}`,
			);
		});
		const pageToRunningMs = Date.now() - bootStarted;
		const harnessError = await page.evaluate(() => window.__v64Error ?? null);
		assert.equal(harnessError, null, `harness boot error: ${harnessError}`);

		const identity = await page.evaluate(() => ({
			state: window.machine.state,
			capabilities: window.machine.capabilities,
			stats: window.machine.stats(),
		}));
		assert.equal(identity.state, "running");
		assert.deepEqual(identity.capabilities.network, ["wisp"], "capabilities.network must report wisp");
		assert.equal(identity.stats.network?.mode, "wisp");
		assert.equal(identity.stats.network?.nic, "e1000");
		assert.equal(identity.stats.network?.guestAddress, EXPECTED_ADDRESS);
		assert.equal(identity.stats.network?.router, EXPECTED_ROUTER);
		assert.equal(identity.stats.network?.dns, EXPECTED_ROUTER);
		assert.equal(identity.stats.network?.dnsMethod, "doh");
		assert.ok(
			identity.stats.integrity.assets.some((asset) => asset.name === "netAdapter"),
			"the e1000 plugin must be fetched and hashed before v64 starts",
		);
		result.measurements.page_to_running_ms = pageToRunningMs;
		result.measurements.sdk_boot_ms = identity.stats.boot.bootMs;
		result.measurements.load_ms = identity.stats.boot.loadMs;
		result.measurements.start_to_login_ms = identity.stats.boot.startToLoginMs;
		result.measurements.login_to_shell_ms = identity.stats.boot.loginToShellMs;
		result.options.capabilities = identity.capabilities;
		result.options.stats_network = identity.stats.network;
		result.options.integrity = identity.stats.integrity;
		log(
			`running: SDK boot ${identity.stats.boot.bootMs} ms (page ${pageToRunningMs} ms), ` +
			`NIC ${identity.stats.network.nic}, relay ${identity.stats.network.relay}`,
		);

		// The NIC must be a real PCI device the guest kernel bound a driver to.
		const link = await pollExec(
			page,
			"sh",
			["-c", "ip -o link show eth0 2>&1 || true"],
			"eth0",
			NETWORK_TIMEOUT_MS,
			"eth0 link",
		);
		const driver = await page.evaluate(() =>
			window.machine.exec("sh", ["-c", "readlink -f /sys/class/net/eth0/device/driver 2>&1 || true"]),
		);
		const pci = await page.evaluate(() =>
			window.machine.exec("sh", [
				"-c",
				"cat /sys/class/net/eth0/device/vendor /sys/class/net/eth0/device/device 2>&1 || true",
			]),
		);
		const lspci = await page.evaluate(() =>
			window.machine.exec("sh", ["-c", "lspci 2>/dev/null | grep -i ethernet || true"]),
		);
		result.guest.link = {
			command: "ip -o link show eth0",
			stdout: link.result.stdout.trim(),
			durationMs: link.result.durationMs,
			waitMs: link.elapsedMs,
		};
		result.guest.driver = {
			command: "readlink -f /sys/class/net/eth0/device/driver",
			stdout: driver.stdout.trim(),
			exitCode: driver.exitCode,
		};
		result.guest.pci = {
			id: pci.stdout.trim().replace(/\s+/g, " "),
			lspci: lspci.stdout.trim(),
		};
		assert.match(driver.stdout, /e1000/, "the guest did not bind the e1000 driver");
		assert.match(pci.stdout, /0x8086/i, "the guest did not see the Intel PCI vendor ID");
		assert.match(pci.stdout, /0x100e/i, "the guest NIC is not an 82540EM (device 0x100e)");
		log(`NIC: PCI ${pci.stdout.trim().replace(/\s+/g, " ")} · driver ${driver.stdout.trim()}`);

		// Obtain a lease. Alpine's live ISO does not run a DHCP client on eth0
		// by itself, so run busybox udhcpc explicitly; the Wisp adapter is the
		// DHCP server (it offers 192.168.86.100 and the router/DNS below).
		const before = await page.evaluate(() =>
			window.machine.exec("sh", ["-c", "ip -4 -o addr show eth0 2>&1 || true"]),
		);
		let dhcp = null;
		if (!before.stdout.includes(EXPECTED_ADDRESS)) {
			dhcp = await pollExec(
				page,
				"sh",
				[
					"-c",
					"ip link set eth0 up 2>&1; sleep 1; " +
						"udhcpc -i eth0 -q -n -t 5 -T 2 2>&1; echo DHCP_EXIT=$?",
				],
				"DHCP_EXIT=",
				NETWORK_TIMEOUT_MS,
				"udhcpc lease",
			);
			result.guest.dhcp = {
				command: "ip link set eth0 up; udhcpc -i eth0 -q -n -t 5 -T 2",
				stdout: dhcp.result.stdout.trim(),
				exitCode: dhcp.result.exitCode,
				durationMs: dhcp.result.durationMs,
			};
			log(`DHCP: ${dhcp.result.stdout.trim().replace(/\r?\n/g, " | ")}`);
		} else {
			result.guest.dhcp = { command: null, note: "the image already had an address before udhcpc" };
		}

		const address = await pollExec(
			page,
			"sh",
			["-c", "ip -4 -o addr show eth0 2>&1"],
			EXPECTED_ADDRESS,
			NETWORK_TIMEOUT_MS,
			"guest address",
		);
		const addr = await page.evaluate(() => window.machine.exec("ip", ["addr"]));
		result.guest.address = {
			command: "ip -4 -o addr show eth0",
			stdout: address.result.stdout.trim(),
			full_ip_addr: addr.stdout.trim(),
			durationMs: address.result.durationMs,
		};
		assert.match(address.result.stdout, new RegExp(`${EXPECTED_ADDRESS.replaceAll(".", "\\.")}/24`));
		log(`address: ${address.result.stdout.trim()}`);

		// The kernel's own route table: a default route through 192.168.86.1.
		const route = await page.evaluate(() => window.machine.exec("cat", ["/proc/net/route"]));
		const ipRoute = await page.evaluate(() => window.machine.exec("ip", ["route"]));
		result.guest.route = {
			command: "cat /proc/net/route",
			stdout: route.stdout.trim(),
			ip_route: ipRoute.stdout.trim(),
		};
		const defaultRoute = route.stdout
			.split(/\r?\n/)
			.find((line) => line.split(/\s+/)[0] === "eth0" && line.split(/\s+/)[1] === "00000000");
		assert.ok(defaultRoute, `/proc/net/route has no eth0 default route:\n${route.stdout}`);
		const gatewayHex = (defaultRoute.split(/\s+/)[2] ?? "").toUpperCase();
		// 192.168.86.1 in the kernel's little-endian hex representation.
		assert.equal(gatewayHex, "0156A8C0", `default gateway ${gatewayHex} is not 192.168.86.1`);
		assert.match(ipRoute.stdout, /default via 192\.168\.86\.1/);
		log(`route: ${ipRoute.stdout.trim().replace(/\r?\n/g, " | ")}`);

		// DNS comes from the adapter's DHCP answer; resolution itself is the
		// browser's DoH path inside v64, not DNS over the relay.
		const resolv = await page.evaluate(() => window.machine.exec("cat", ["/etc/resolv.conf"]));
		result.guest.dns = {
			command: "cat /etc/resolv.conf",
			stdout: resolv.stdout.trim(),
			exitCode: resolv.exitCode,
		};
		assert.match(resolv.stdout, /nameserver 192\.168\.86\.1/);
		log(`dns: ${resolv.stdout.trim().replace(/\r?\n/g, " | ")}`);

		// Real HTTP through Wisp. Retry once: the first connection also warms
		// the browser's DoH lookup and v64's Wisp stream.
		let http = null;
		let httpError = null;
		for (let attempt = 0; attempt < 3; attempt++) {
			http = await page.evaluate(() =>
				window.machine.exec("sh", ["-c", "wget -T 30 -O - http://example.com 2>&1"]),
			);
			if (http.exitCode === 0 && http.stdout.includes(EXPECTED_HTTP)) break;
			httpError = http;
			await new Promise((resolve) => setTimeout(resolve, 2000));
		}
		result.guest.http = {
			command: "wget -T 30 -O - http://example.com",
			exitCode: http?.exitCode ?? null,
			durationMs: http?.durationMs ?? null,
			first_lines: (http?.stdout ?? "").split(/\r?\n/).slice(0, 8),
			body_bytes: (http?.stdout ?? "").length,
		};
		assert.equal(http?.exitCode, 0, `wget failed:\n${tail(http?.stdout ?? String(httpError), 2000)}`);
		assert.match(http.stdout, /<title>Example Domain<\/title>/, "HTTP body is not example.com's");
		log(`HTTP: exit 0, ${http.stdout.length} bytes, "Example Domain" present`);

		// Evidence: serial mentions the lease and the HTTP body; capture the
		// VGA canvas and the page.
		await readSerial();
		result.serial = {
			chars: serial.length,
			lease: /lease of 192\.168\.86\.100 obtained/.test(serial),
			example_domain: serial.includes(EXPECTED_HTTP),
			dhcp_exit: serial.includes("DHCP_EXIT=0"),
			tail: tail(serial, 2500),
		};
		assert.ok(result.serial.lease || dhcp?.result.stdout.includes("lease of 192.168.86.100"),
			"neither the serial log nor udhcpc reported the 192.168.86.100 lease");
		assert.ok(serial.includes(EXPECTED_HTTP), "the serial transcript has no HTTP body");

		const dataUrl = await page.evaluate(() => window.machine.screenshot());
		assert.match(dataUrl, /^data:image\/png;base64,/);
		fs.writeFileSync(CANVAS_PNG, Buffer.from(dataUrl.split(",")[1], "base64"));
		await page.screenshot({ path: PAGE_PNG });

		const finalStats = await page.evaluate(() => window.machine.stats());
		result.measurements.exec_calls = finalStats.exec.calls;
		result.measurements.exec_failures = finalStats.exec.failures;
		result.measurements.serial_bytes = finalStats.serial.bytes;
		assert.equal(finalStats.exec.failures, 0, `exec failures: ${finalStats.exec.failures}`);
		assert.deepEqual(pageErrors, [], "page errors: " + pageErrors.join("; "));
		result.page_errors = pageErrors;
		result.console_errors = consoleErrors;
		result.gate = "passed";

		await page.evaluate(() => window.machine.stop());
		const stopped = await page.evaluate(() => window.machine.state);
		assert.equal(stopped, "stopped");
		result.measurements.stopped = true;
		return true;
	} catch (error) {
		result.failure = error && error.stack || String(error);
		throw error;
	} finally {
		await readSerial();
		fs.writeFileSync(SERIAL_LOG, serial);
		result.finished_at = new Date().toISOString();
		result.serial_bytes = serial.length;
		if (!result.serial || !result.serial.tail) result.serial = { chars: serial.length, tail: tail(serial) };
		result.page_errors = pageErrors;
		result.console_errors = consoleErrors;
		fs.writeFileSync(RESULT_JSON, JSON.stringify(result, null, 2) + "\n");
		await page.close().catch(() => {});
		await browser.close().catch(() => {});
		await running.close();
		await relay.stop();
	}
}

let passed = false;
try {
	passed = await main();
	if (passed) {
		log("GATE PASSED");
		log("results: " + path.relative(REPO_ROOT, RESULT_JSON));
	}
} catch (error) {
	console.error("[v64-network] GATE FAILED: " + (error && error.message || error));
	console.error("[v64-network] evidence: " + path.relative(REPO_ROOT, RESULT_JSON));
	process.exitCode = 1;
}
