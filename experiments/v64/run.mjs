#!/usr/bin/env node
// Deterministic v64 x86_64 proof, run in headless Chromium.
//
//   pnpm test:v64
//
// It boots the pinned Alpine 3.24 x86_64 live ISO through the pinned v64
// release build, logs in over the serial console, and fails unless:
//   - `uname -m` is exactly x86_64 (and getconf LONG_BIT is 64);
//   - /proc/cpuinfo advertises long mode (`lm`);
//   - `$((6*7))` is 42;
//   - sha256("webmachine-v64") is the expected digest;
//   - the VGA canvas has non-trivial pixels;
//   - the ISO was streamed with HTTP Range requests;
//   - the 20k shell loop completes and is timed.
//
// The measurements go to experiments/v64/results/.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "@playwright/test";
import { ROOT, RESULT_DIR, start_server } from "./server.mjs";

const SCREENSHOT = path.join(RESULT_DIR, "screenshot.png");
const CANVAS_PNG = path.join(RESULT_DIR, "canvas.png");
const SERIAL_LOG = path.join(RESULT_DIR, "serial.txt");
const RESULT_JSON = path.join(RESULT_DIR, "latest.json");

const EXPECTED_HASH = createHash("sha256").update("webmachine-v64").digest("hex");
const BOOT_TIMEOUT = Number(process.env.V64_BOOT_TIMEOUT_MS || 300_000);
const COMMAND_TIMEOUT = Number(process.env.V64_COMMAND_TIMEOUT_MS || 120_000);
const POLL_MS = 100;

const result = {
    schema: 1,
    experiment: "v64-alpine-x86_64-spike",
    started_at: new Date().toISOString(),
    finished_at: null,
    gate: "failed",
    failure: null,
    proof: {},
    measurements: {},
    artifacts: null,
    browser: null,
    screenshots: {
        page: path.relative(ROOT, SCREENSHOT),
        canvas: path.relative(ROOT, CANVAS_PNG),
        serial_log: path.relative(ROOT, SERIAL_LOG),
    },
};

function log(message)
{
    console.log("[v64] " + message);
}

function tail(text, length = 4000)
{
    return text.length > length ? text.slice(-length) : text;
}

async function main()
{
    fs.mkdirSync(RESULT_DIR, { recursive: true });
    log("expected sha256(\"webmachine-v64\") = " + EXPECTED_HASH);

    const running = await start_server();
    const artifacts = running.artifacts;
    result.artifacts = {
        v64_commit: artifacts.v64.commit,
        v64_source: artifacts.v64.source,
        iso: artifacts.iso,
        build: artifacts.artifacts,
        bios: artifacts.bios,
        host: artifacts.host,
    };
    log(`serving ${running.url}/ (ISO ${artifacts.iso.size} bytes)`);

    const browser = await chromium.launch({
        headless: true,
        args: ["--no-sandbox"],
    });
    result.browser = { version: browser.version() };
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    const page_errors = [];
    const console_errors = [];
    page.on("pageerror", error => page_errors.push(String(error)));
    page.on("console", message => {
        if(message.type() === "error") console_errors.push(message.text());
    });

    let serial = "";
    const get_serial = async () => {
        serial = await page.evaluate(() => window.v64 ? window.v64.state().serial : "");
        return serial;
    };

    async function wait_for(regex, timeout, label)
    {
        const started = Date.now();
        while(Date.now() - started < timeout)
        {
            const text = await get_serial();
            if(regex.test(text)) return text;
            if(/Kernel panic|-sh: syntax error|not implemented/.test(text))
            {
                throw new Error(`${label}: the guest reported a failure; serial tail:\n${tail(text, 1500)}`);
            }
            const state = await page.evaluate(() => window.v64 ? window.v64.state() : null);
            if(state && state.error) throw new Error(`${label}: emulator error: ${state.error}`);
            if(page_errors.length) throw new Error(`${label}: page error: ${page_errors[0]}`);
            await page.waitForTimeout(POLL_MS);
        }
        throw new Error(`${label}: timeout after ${timeout} ms; serial tail:\n${tail(serial, 1500)}`);
    }

    const page_started = performance.now();
    try
    {
        await page.goto(running.url + "/", { waitUntil: "domcontentloaded" });
        result.browser.user_agent = await page.evaluate(() => navigator.userAgent);

        await wait_for(/localhost login:/, BOOT_TIMEOUT, "boot to login");
        const s0 = await page.evaluate(() => window.v64.state());
        result.measurements.page_start_to_login_ms = Math.round(performance.now() - page_started);
        result.measurements.emulator_start_to_login_ms = s0.loginAt !== null && s0.startedAt !== null
            ? Math.round(s0.loginAt - s0.startedAt) : null;
        log(`login: ${result.measurements.emulator_start_to_login_ms} ms after emulator start`);

        await page.evaluate(() => window.v64.send("root\n"));
        await wait_for(/localhost:~#/, COMMAND_TIMEOUT, "login to shell prompt");
        const s1 = await page.evaluate(() => window.v64.state());
        result.measurements.login_to_shell_ms = s1.loginAt !== null && s1.shellAt !== null
            ? Math.round(s1.shellAt - s1.loginAt) : null;
        result.measurements.page_start_to_shell_ms = Math.round(performance.now() - page_started);
        log(`shell: ${result.measurements.login_to_shell_ms} ms after login`);

        // (a) architecture, (b) arithmetic and a checksum of known input.
        const proof_command = [
            "( printf '\\n'; echo V64_PROOF_BEGIN",
            "uname -m",
            "getconf LONG_BIT",
            "grep -m1 '^flags' /proc/cpuinfo",
            "echo V64_ARITH=$((6*7))",
            "printf 'webmachine-v64' | sha256sum",
            "echo V64_PROOF_END",
            // Show the same proof on the VGA text console (tty1), not only on
            // the serial console. The canvas screenshot then contains the
            // guest's own output instead of just the boot screen.
            ") 2>&1 | tee /dev/tty1",
        ].join("; ") + "\n";
        await page.evaluate(command => window.v64.send(command), proof_command);
        await wait_for(/\r\nV64_PROOF_END\r\n/, COMMAND_TIMEOUT, "proof commands");
        const proof_serial = await get_serial();
        const proof_start = proof_serial.lastIndexOf("V64_PROOF_BEGIN");
        assert.ok(proof_start >= 0, "proof output was not found on the serial console");
        const proof_output = proof_serial.slice(proof_start);
        const lines = proof_output.split(/\r?\n/).map(line => line.trim());
        const uname = lines[lines.indexOf("x86_64")] === "x86_64" ? "x86_64" : null;
        const long_bit = lines.includes("64") ? "64" : null;
        const flags_line = lines.find(line => /^flags\s*:/.test(line)) || "";
        const flags = flags_line.replace(/^flags\s*:\s*/, "").split(/\s+/).filter(Boolean);
        const arith = proof_output.match(/V64_ARITH=(\d+)/)?.[1] || null;
        const digest = proof_output.match(/^([0-9a-f]{64})\s+-/m)?.[1] || null;

        result.proof.uname_m = uname;
        result.proof.getconf_long_bit = long_bit;
        result.proof.cpu_flags = { has_lm: flags.includes("lm"), has_avx2: flags.includes("avx2"), count: flags.length };
        result.proof.arithmetic_6x7 = arith;
        result.proof.sha256 = { input: "webmachine-v64", expected: EXPECTED_HASH, actual: digest, ok: digest === EXPECTED_HASH };

        assert.equal(uname, "x86_64", "uname -m must be x86_64");
        assert.equal(long_bit, "64", "getconf LONG_BIT must be 64");
        assert.ok(flags.includes("lm"), "/proc/cpuinfo must advertise long mode (lm)");
        assert.equal(arith, "42", "$((6*7)) must be 42");
        assert.equal(digest, EXPECTED_HASH, "sha256sum output must match the known digest");
        log(`proof: uname -m=${uname}, LONG_BIT=${long_bit}, lm=${flags.includes("lm")}, 6*7=${arith}, sha256 ok`);

        // (c) The display path: the ScreenAdapter draws text mode with the
        // guest's VGA font, so the canvas must contain boot/console pixels.
        const canvas_before_loop = await page.evaluate(() => window.v64.canvas_stats());
        result.measurements.canvas = canvas_before_loop;
        assert.ok(canvas_before_loop.width > 0 && canvas_before_loop.height > 0, "canvas has no size");
        assert.ok(canvas_before_loop.lit >= 1000, `canvas is nearly blank (${canvas_before_loop.lit} lit pixels)`);
        assert.ok(canvas_before_loop.colours >= 2, "canvas has fewer than two colours");
        log(`canvas: ${canvas_before_loop.width}x${canvas_before_loop.height}, ${canvas_before_loop.lit} lit pixels, ${canvas_before_loop.colours} colours`);

        // (d) The 20k shell loop, timed from the serial write to the marker's
        // last byte. The guest's own `time` output is recorded beside it.
        const loop_command = "{ time sh -c 'i=0; while [ $i -lt 20000 ]; do i=$((i+1)); done'; echo V64_LOOP_DONE; } 2>&1 | tee /dev/tty1\n";
        await page.evaluate(([command, marker]) => window.v64.send_timed(command, marker), [loop_command, "V64_LOOP_DONE"]);
        await wait_for(/\r\nV64_LOOP_DONE\r\n/, COMMAND_TIMEOUT, "20k shell loop");
        await page.waitForFunction(() => window.v64.state().timed && window.v64.state().timed.end !== null, null, { timeout: 10_000 });
        const timed = await page.evaluate(() => window.v64.state().timed);
        const loop_serial = await get_serial();
        const loop_at = loop_serial.lastIndexOf("V64_LOOP_DONE");
        const loop_text = loop_serial.slice(Math.max(0, loop_at - 800), loop_at);
        const guest_time = [...loop_text.matchAll(/real\s+(\d+)m\s*([\d.]+)s/g)].at(-1);
        result.measurements.loop = {
            iterations: 20000,
            wall_ms: Math.round(timed.end - timed.start),
            guest_real_s: guest_time ? Number(guest_time[1]) * 60 + Number(guest_time[2]) : null,
            iterations_per_second: Math.round(20000 / ((timed.end - timed.start) / 1000)),
        };
        log(`20k loop: ${result.measurements.loop.wall_ms} ms wall` +
            (result.measurements.loop.guest_real_s !== null ? `, guest time ${result.measurements.loop.guest_real_s.toFixed(3)} s` : ""));
        assert.ok(Number.isFinite(result.measurements.loop.wall_ms) && result.measurements.loop.wall_ms > 0, "loop timing is invalid");

        // The shell must still be alive after the loop.
        await page.evaluate(() => window.v64.send("echo V64_SHELL_ALIVE\n"));
        await wait_for(/\r\nV64_SHELL_ALIVE\r\n/, 30_000, "shell after the loop");

        const canvas_after_loop = await page.evaluate(() => window.v64.canvas_stats());
        result.measurements.canvas_after_loop = canvas_after_loop;

        // Screenshots: the whole page and the raw VGA canvas.
        await page.screenshot({ path: SCREENSHOT });
        const data_url = await page.evaluate(() => window.v64.canvas_png());
        fs.writeFileSync(CANVAS_PNG, Buffer.from(data_url.split(",")[1], "base64"));

        result.proof.iso_range = {
            range_requests: running.stats.range_requests,
            range_status_206: running.stats.range_status[206],
            full_iso_requests: running.stats.full_iso_requests,
            iso_bytes_sent: running.stats.iso_bytes_sent,
        };
        result.proof.canvas_non_trivial = canvas_before_loop.lit >= 1000 && canvas_before_loop.colours >= 2;
        result.proof.page_errors = page_errors;
        result.proof.console_errors = console_errors.length;

        assert.ok(running.stats.range_requests > 0, "the ISO was not requested with HTTP Range");
        assert.ok(running.stats.range_status[206] > 0, "the server did not answer any Range request with 206");
        assert.equal(page_errors.length, 0, "page errors: " + page_errors.join("; "));
        log(`ISO: ${running.stats.range_requests} Range requests, ${running.stats.iso_bytes_sent} bytes served`);

        result.gate = "passed";
    }
    catch(error)
    {
        result.failure = error && error.stack || String(error);
        throw error;
    }
    finally
    {
        serial = await get_serial().catch(() => serial);
        fs.writeFileSync(SERIAL_LOG, serial);
        result.finished_at = new Date().toISOString();
        result.serial_tail = tail(serial);
        result.serial_bytes = serial.length;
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
    log("results: " + path.relative(ROOT, RESULT_JSON));
}
catch(error)
{
    console.error("[v64] GATE FAILED: " + (error && error.message || error));
    console.error("[v64] evidence: " + path.relative(ROOT, RESULT_JSON));
    process.exitCode = 1;
}
