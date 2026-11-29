#!/usr/bin/env node
// Deterministic v64 SDK proof: the package's public API boots a real Alpine
// x86_64 live ISO in headless Chromium and proves where the commands ran.
//
//   pnpm build && pnpm test:v64-sdk
//
// The gate fails unless all of these are true:
//   - V64Machine.boot() reaches state "running" and exec is usable;
//   - exec("uname", ["-m"]) returns exactly x86_64;
//   - exec("sh", ["-c", "echo X86-$((6*7))"]) returns exactly X86-42;
//   - a non-zero guest exit status is parsed (sh -c 'exit 7' -> 7);
//   - onOutput/write/replay see a live serial command result;
//   - the VGA text canvas is non-blank;
//   - the ISO was streamed with HTTP Range requests, not downloaded whole;
//   - the measured SDK boot stays inside the declared budget.
//
// Evidence is written to packages/v64/results/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

import { DIST_DIR, startV64HarnessServer } from "../harness/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../..");
const RESULT_DIR = path.join(PACKAGE_ROOT, "results");
const RESULT_JSON = path.join(RESULT_DIR, "latest.json");
const SCREENSHOT = path.join(RESULT_DIR, "screenshot.png");
const CANVAS_PNG = path.join(RESULT_DIR, "canvas.png");
const SERIAL_LOG = path.join(RESULT_DIR, "serial.txt");

function envInt(name, fallback)
{
    const value = process.env[name];
    if(value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if(!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
    return Math.round(parsed);
}

const BOOT_TIMEOUT_MS = envInt("V64_BOOT_TIMEOUT_MS", 300_000);
const BOOT_BUDGET_MS = envInt("V64_BOOT_BUDGET_MS", 180_000);
const COMMAND_TIMEOUT_MS = envInt("V64_COMMAND_TIMEOUT_MS", 120_000);
const PAGE_TIMEOUT_MS = BOOT_TIMEOUT_MS + 60_000;
const POLL_MS = 200;

const result = {
    schema: 1,
    proof: "v64-sdk-alpine-x86_64",
    started_at: new Date().toISOString(),
    finished_at: null,
    gate: "failed",
    failure: null,
    budget: {
        boot_timeout_ms: BOOT_TIMEOUT_MS,
        boot_budget_ms: BOOT_BUDGET_MS,
        command_timeout_ms: COMMAND_TIMEOUT_MS,
        page_timeout_ms: PAGE_TIMEOUT_MS,
    },
    proof_values: {},
    measurements: {},
    machine: null,
    artifacts: null,
    browser: null,
    screenshots: {
        page: path.relative(REPO_ROOT, SCREENSHOT),
        canvas: path.relative(REPO_ROOT, CANVAS_PNG),
        serial_log: path.relative(REPO_ROOT, SERIAL_LOG),
    },
};

function log(message)
{
    console.log("[v64-sdk] " + message);
}

function tail(text, length = 4000)
{
    return text.length > length ? text.slice(-length) : text;
}

async function main()
{
    fs.mkdirSync(RESULT_DIR, { recursive: true });
    if(!fs.existsSync(path.join(DIST_DIR, "index.js")))
    {
        throw new Error(`missing ${path.join(DIST_DIR, "index.js")}: run \`pnpm build\` first`);
    }
    log(`boot budget: ${BOOT_BUDGET_MS} ms; timeout: ${BOOT_TIMEOUT_MS} ms`);

    const running = await startV64HarnessServer();
    result.artifacts = running.artifacts;
    log(`serving ${running.url}/ (ISO ${running.artifacts.iso.size} bytes)`);

    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    result.browser = { version: browser.version() };
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    const page_errors = [];
    const console_errors = [];
    page.on("pageerror", error => page_errors.push(String(error)));
    page.on("console", message => {
        if(message.type() === "error") console_errors.push(message.text());
    });

    let serial = "";
    async function read_serial()
    {
        serial = await page.evaluate(() => window.machine ? window.machine.getSerial() : "").catch(() => serial);
        return serial;
    }

    try
    {
        await page.goto(running.url + "/", { waitUntil: "domcontentloaded" });
        result.browser.user_agent = await page.evaluate(() => navigator.userAgent);

        log("booting the Alpine x86_64 ISO through V64Machine.boot()…");
        await page.waitForFunction(
            () => (window.machine && window.machine.state === "running") || window.__v64Error,
            undefined,
            { timeout: PAGE_TIMEOUT_MS },
        ).catch(error => {
            throw new Error(`${error.message}\npage errors: ${page_errors.join("; ")}\nserial tail:\n${tail(serial, 1500)}`);
        });

        const harness_error = await page.evaluate(() => window.__v64Error ?? null);
        assert.equal(harness_error, null, `harness boot error: ${harness_error}`);

        const identity = await page.evaluate(() => ({
            state: window.machine.state,
            booted: window.machine.booted,
            stopped: window.machine.stopped,
            capabilities: window.machine.capabilities,
            stats: window.machine.stats(),
            bootWallMs: window.__v64BootWallMs,
            progress: window.__v64Progress ?? null,
        }));
        result.machine = {
            state: identity.state,
            booted: identity.booted,
            stopped: identity.stopped,
            capabilities: identity.capabilities,
            stats: identity.stats,
        };
        result.measurements.page_boot_wall_ms = identity.bootWallMs;
        result.measurements.sdk_boot_ms = identity.stats.boot.bootMs;
        result.measurements.load_ms = identity.stats.boot.loadMs;
        result.measurements.start_to_login_ms = identity.stats.boot.startToLoginMs;
        result.measurements.login_to_shell_ms = identity.stats.boot.loginToShellMs;

        assert.equal(identity.state, "running");
        assert.equal(identity.booted, true);
        assert.equal(identity.stopped, false);
        assert.equal(identity.capabilities.backend, "v64");
        assert.equal(identity.capabilities.guestArch, "x86_64");
        assert.equal(identity.capabilities.execution, "full-system-emulation");
        assert.equal(identity.capabilities.smp, false);
        assert.equal(identity.capabilities.cpus, 1);
        assert.deepEqual(identity.capabilities.display, ["text-vga"]);
        assert.deepEqual(identity.capabilities.persistence, []);
        assert.equal(identity.capabilities.acpi, false);
        assert.equal(identity.capabilities.firmware, "bios");
        assert.equal(identity.capabilities.secureBoot, false);
        assert.equal(identity.capabilities.tpm, false);
        assert.deepEqual(identity.capabilities.network, []);
        assert.equal(identity.capabilities.snapshots, false);
        assert.equal(identity.capabilities.exec, true);
        assert.equal(identity.capabilities.runtimeResize, false);
        assert.equal(identity.stats.backend, "v64");
        assert.equal(identity.stats.cpus, 1);
        assert.equal(identity.stats.smp, false);
        assert.equal(identity.stats.memoryMiB, 512);
        assert.ok(identity.stats.uptimeMs > 0, "uptime must be measured");
        assert.ok(identity.stats.serial.bytes > 0, "serial bytes must be recorded");
        assert.ok(identity.stats.iso && identity.stats.iso.size === running.artifacts.iso.size, "ISO metadata");
        assert.ok(
            identity.stats.boot.bootMs > 0 && identity.stats.boot.bootMs <= BOOT_BUDGET_MS,
            `SDK boot ${identity.stats.boot.bootMs} ms exceeds the ${BOOT_BUDGET_MS} ms budget`,
        );
        log(
            `running: boot ${identity.stats.boot.bootMs} ms (page ${identity.bootWallMs} ms), ` +
            `load ${identity.stats.boot.loadMs} ms, login ${identity.stats.boot.startToLoginMs} ms`,
        );

        // (a) The guest architecture, through the SDK's serial `exec`.
        const uname = await page.evaluate(() => window.machine.exec("uname", ["-m"], { timeoutMs: 60_000 }));
        assert.equal(uname.exitCode, 0, `uname exit status: ${uname.exitCode}`);
        assert.equal(uname.stdout.trim(), "x86_64", `uname -m output: ${JSON.stringify(uname.stdout)}`);
        assert.ok(!uname.stdout.trim().includes("\n"), "uname -m must be one exact value");
        result.proof_values.uname_m = uname.stdout.trim();
        result.measurements.exec_uname_ms = uname.durationMs;
        log(`uname -m: ${JSON.stringify(uname.stdout.trim())} (exit ${uname.exitCode}, ${uname.durationMs} ms)`);

        // (b) Arithmetic evaluated by the guest's own shell.
        const arithmetic = await page.evaluate(
            () => window.machine.exec("sh", ["-c", "echo X86-$((6*7))"], { timeoutMs: 60_000 }),
        );
        assert.equal(arithmetic.exitCode, 0);
        assert.equal(arithmetic.stdout.trim(), "X86-42", `arithmetic output: ${JSON.stringify(arithmetic.stdout)}`);
        result.proof_values.arithmetic_6x7 = arithmetic.stdout.trim();
        result.measurements.exec_arith_ms = arithmetic.durationMs;
        log(`sh -c echo X86-$((6*7)): ${JSON.stringify(arithmetic.stdout.trim())} (${arithmetic.durationMs} ms)`);

        // (c) A non-zero exit status is parsed, not guessed.
        const failing = await page.evaluate(() => window.machine.exec("sh", ["-c", "exit 7"], { timeoutMs: 60_000 }));
        assert.equal(failing.exitCode, 7, `expected exit 7, got ${failing.exitCode}`);
        assert.equal(failing.stdout, "");
        result.proof_values.exit_status = failing.exitCode;
        result.measurements.exec_exit_ms = failing.durationMs;
        log(`sh -c 'exit 7': exit ${failing.exitCode}`);

        // (d) The console API: onOutput, write and the replay buffer. The marker
        // is computed in the guest, so seeing WM_CONSOLE-42 is not just the echo
        // of the typed command.
        const console_proof = await page.evaluate(async () => {
            let chunks = 0;
            const unsubscribe = window.machine.onOutput(() => { chunks++; });
            window.machine.write("echo WM_CONSOLE-$((6*7))\n");
            const deadline = performance.now() + 20_000;
            while(performance.now() < deadline && !window.machine.getSerial().includes("WM_CONSOLE-42"))
            {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            unsubscribe();
            return {
                chunks,
                has_marker: window.machine.getSerial().includes("WM_CONSOLE-42"),
                replay_chars: window.machine.getSerial().length,
            };
        });
        assert.ok(console_proof.chunks > 0, "onOutput did not deliver serial chunks");
        assert.ok(console_proof.has_marker, "the guest did not execute the console command");
        assert.ok(console_proof.replay_chars > 1000, "the replay buffer is unexpectedly small");
        result.proof_values.console = console_proof;
        log(`console: ${console_proof.chunks} chunks, ${console_proof.replay_chars} replay chars, marker ok`);

        // (e) The VGA text canvas is live, not a blank placeholder.
        const canvas = await page.evaluate(() => window.machine.canvasStats());
        result.measurements.canvas = canvas;
        assert.ok(canvas.width > 0 && canvas.height > 0, "canvas has no size");
        assert.ok(canvas.lit >= 1000, `canvas is nearly blank (${canvas.lit} lit pixels)`);
        assert.ok(canvas.colours >= 2, `canvas has fewer than two colours (${canvas.colours})`);
        result.proof_values.canvas = canvas;
        const frame = await page.evaluate(() => {
            const current = window.machine.frame();
            return {
                width: current.width,
                height: current.height,
                bytes: current.data.length,
            };
        });
        assert.equal(frame.width, canvas.width);
        assert.equal(frame.height, canvas.height);
        assert.equal(frame.bytes, canvas.width * canvas.height * 4);
        result.proof_values.frame = frame;
        log(`canvas: ${canvas.width}x${canvas.height}, ${canvas.lit} lit pixels, ${canvas.colours} colours, frame ${frame.bytes} bytes`);

        // (f) Serial evidence.
        await read_serial();
        assert.ok(serial.includes("localhost login:"), "serial log has no login prompt");
        assert.ok(serial.includes("x86_64"), "serial log has no x86_64 output");
        assert.ok(serial.includes("X86-42"), "serial log has no X86-42 output");
        assert.ok(serial.includes("WM_CONSOLE-42"), "serial log has no console marker");
        result.proof_values.serial = {
            chars: serial.length,
            login_prompt: true,
            x86_64: true,
            x86_42: true,
            console_marker: true,
        };

        // (g) PNG evidence: the raw VGA canvas and the full page.
        const data_url = await page.evaluate(() => window.machine.screenshot());
        assert.match(data_url, /^data:image\/png;base64,/, "canvas screenshot is not a PNG data URL");
        fs.writeFileSync(CANVAS_PNG, Buffer.from(data_url.split(",")[1], "base64"));
        await page.screenshot({ path: SCREENSHOT });

        // (h) The ISO must be streamed with Range requests.
        const iso_range = {
            range_requests: running.stats.range_requests,
            range_status_206: running.stats.range_status[206],
            full_iso_requests: running.stats.full_iso_requests,
            iso_bytes_sent: running.stats.iso_bytes_sent,
        };
        result.proof_values.iso_range = iso_range;
        assert.ok(iso_range.range_requests > 0, "the ISO was not requested with HTTP Range");
        assert.ok(iso_range.range_status_206 > 0, "the server sent no 206 Range responses");
        assert.equal(iso_range.full_iso_requests, 0, "the ISO was requested without Range");
        log(`ISO: ${iso_range.range_requests} Range requests, ${iso_range.iso_bytes_sent} bytes served`);

        // (i) Final exec counters, then the lifecycle stop path.
        const final_stats = await page.evaluate(() => window.machine.stats());
        assert.equal(final_stats.state, "running");
        assert.equal(final_stats.exec.calls, 3, `expected 3 exec calls, saw ${final_stats.exec.calls}`);
        assert.equal(final_stats.exec.failures, 0);
        assert.ok(final_stats.exec.lastDurationMs > 0);
        result.machine.final_stats = final_stats;

        await page.evaluate(() => window.machine.stop());
        const stopped = await page.evaluate(() => ({
            state: window.machine.state,
            booted: window.machine.booted,
            stopped: window.machine.stopped,
            stats: window.machine.stats(),
        }));
        assert.equal(stopped.state, "stopped");
        assert.equal(stopped.booted, false);
        assert.equal(stopped.stopped, true);
        assert.equal(stopped.stats.state, "stopped");
        result.proof_values.stop = {
            state: stopped.state,
            booted: stopped.booted,
            stopped: stopped.stopped,
            uptime_ms: stopped.stats.uptimeMs,
        };
        log(`stop: state=${stopped.state}, uptime=${Math.round(stopped.stats.uptimeMs)} ms`);

        assert.equal(page_errors.length, 0, "page errors: " + page_errors.join("; "));
        result.proof_values.page_errors = page_errors;
        result.proof_values.console_errors = console_errors;
        result.gate = "passed";
    }
    catch(error)
    {
        result.failure = error && error.stack || String(error);
        throw error;
    }
    finally
    {
        await read_serial();
        fs.writeFileSync(SERIAL_LOG, serial);
        result.finished_at = new Date().toISOString();
        result.serial_bytes = serial.length;
        result.serial_tail = tail(serial);
        result.page_errors = page_errors;
        result.console_errors = console_errors;
        fs.writeFileSync(RESULT_JSON, JSON.stringify(result, null, 2) + "\n");
        await page.close().catch(() => {});
        await browser.close().catch(() => {});
        await running.close();
    }
}

try
{
    await main();
    log("GATE PASSED");
    log("results: " + path.relative(REPO_ROOT, RESULT_JSON));
}
catch(error)
{
    console.error("[v64-sdk] GATE FAILED: " + (error && error.message || error));
    console.error("[v64-sdk] evidence: " + path.relative(REPO_ROOT, RESULT_JSON));
    process.exitCode = 1;
}
