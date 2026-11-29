#!/usr/bin/env node
// Debian 13 installer-screen proof for the v64 SDK: the package boots the
// official Debian 13 (trixie) x86_64 netinst ISO in headless Chromium, edits
// the ISOLINUX entry to put the kernel on ttyS0, and proves the guest reached
// the installer's own debconf UI.
//
//   pnpm setup:v64            # pinned v64 build (BIOS, wasm, plugins)
//   pnpm setup:v64-debian     # fetch + SHA-256 check the netinst ISO
//   pnpm build
//   pnpm test:v64-debian
//
// This is an installer-SCREEN compatibility proof, not an installation:
// nothing is partitioned, downloaded or installed, and no desktop is claimed.
//
// Success is the serial console showing the installer's language screen:
//   [!!] Select a language
//   Choose the language to be used for the installation process.
//   <Tab> moves; <Space> selects; <Enter> activates buttons
// The ISOLINUX menu (VGA, before the edit), the VGA state at the marker and
// the full serial transcript are committed as evidence. The gate skips with a
// clear message when the ISO or the pinned v64 build is not staged.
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
const RESULT_JSON = path.join(RESULT_DIR, "debian.json");
const CANVAS_PNG = path.join(RESULT_DIR, "debian-canvas.png");
const BOOT_MENU_PNG = path.join(RESULT_DIR, "debian-boot-menu.png");
const SCREENSHOT = path.join(RESULT_DIR, "debian-screenshot.png");
const SERIAL_LOG = path.join(RESULT_DIR, "debian-serial.txt");
const CACHE = path.join(REPO_ROOT, "experiments/v64/.cache");
const DEBIAN_METADATA = path.join(CACHE, "debian/debian.json");

function envInt(name, fallback)
{
    const value = process.env[name];
    if(value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if(!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
    return Math.round(parsed);
}

// The installer screen is reached in roughly 70-105 s on the shared
// development host. The budget is an assertion, not a performance claim:
// full-system emulation plus the Debian initrd dominate it.
const BUDGET_MS = envInt("V64_DEBIAN_BUDGET_MS", 240_000);
const PAGE_TIMEOUT_MS = BUDGET_MS + 90_000;
const MEMORY_MIB = 1024;

const result = {
    schema: 1,
    proof: "v64-debian-installer-screen",
    started_at: new Date().toISOString(),
    finished_at: null,
    gate: "failed",
    skipped: false,
    failure: null,
    claim: "Debian 13 installer language screen reached under the v64 x86-64 backend; not an installation",
    configuration: {
        distro: "Debian 13 (trixie) x86_64 netinst",
        firmware: "bios (SeaBIOS)",
        machineType: "i440fx",
        cpus: 1,
        memoryMiB: MEMORY_MIB,
        serial: "ttyS0,115200n8 (kernel argument added at the ISOLINUX editor)",
        boot_entry: "default ISOLINUX entry, edited with Tab, then Enter",
        budget_ms: BUDGET_MS,
    },
    iso: null,
    measurements: {},
    proof_values: {},
    attempts: [],
    machine: null,
    artifacts: null,
    browser: null,
    screenshots: {
        canvas: path.relative(REPO_ROOT, CANVAS_PNG),
        boot_menu: path.relative(REPO_ROOT, BOOT_MENU_PNG),
        page: path.relative(REPO_ROOT, SCREENSHOT),
        serial_log: path.relative(REPO_ROOT, SERIAL_LOG),
    },
    limitations: [
        "Installer screen only: no partitioning, package download, install, reboot or first boot.",
        "The kernel console is ttyS0; without the serial argument Debian's default entry draws only on VGA.",
        "Graphical frontend disabled itself ('Framebuffer not available'); the UI is debconf text mode.",
        "No network: the netinst installer could not fetch packages even if the install were continued.",
        "One guest CPU, 1024 MiB, SeaBIOS/i440fx, read-only CD; no disk is attached.",
    ],
};

function log(message)
{
    console.log("[v64-debian] " + message);
}

function tail(text, length = 4000)
{
    return text.length > length ? text.slice(-length) : text;
}

/** Strip the debconf/newt ANSI screen control sequences for a readable log. */
function readable(text)
{
    return text
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
        .replace(/\x1b[()][0-9A-Za-z]/g, "")
        .replace(/[\u000e\u000f]/g, "")
        .replace(/\r/g, "")
        .replace(/[ \t]{3,}/g, "  ")
        .replace(/\n{3,}/g, "\n\n");
}

function missingAssets()
{
    const required = [
        path.join(DIST_DIR, "index.js"),
        path.join(CACHE, "artifacts.json"),
        DEBIAN_METADATA,
    ];
    const missing = required.filter((file) => !fs.existsSync(file));
    try
    {
        const metadata = JSON.parse(fs.readFileSync(DEBIAN_METADATA, "utf8"));
        const iso = path.join(CACHE, "debian", metadata.name);
        if(!fs.existsSync(iso)) missing.push(path.relative(REPO_ROOT, iso));
    }
    catch
    {
        // DEBIAN_METADATA itself is already in `missing` when absent.
    }
    return [...new Set(missing)];
}

async function main()
{
    fs.mkdirSync(RESULT_DIR, { recursive: true });
    const missing = missingAssets();
    if(missing.length)
    {
        result.gate = "skipped";
        result.skipped = true;
        result.failure = "Debian installer assets are not staged: " + missing.join(", ");
        result.finished_at = new Date().toISOString();
        fs.writeFileSync(RESULT_JSON, JSON.stringify(result, null, 2) + "\n");
        log("SKIPPED: " + result.failure);
        log("run `pnpm setup:v64` and `pnpm setup:v64-debian`, then `pnpm build`");
        return;
    }

    const running = await startV64HarnessServer();
    assert.ok(running.debian, "the harness server did not expose the Debian ISO");
    result.artifacts = {
        v64: running.artifacts.v64,
        build: running.artifacts.artifacts,
        bios: running.artifacts.bios,
        iso: running.debian,
    };
    result.iso = running.debian;
    log(`serving ${running.url}/ (${running.debian.name}, ${running.debian.size} bytes)`);
    log(`sha256 ${running.debian.sha256}`);

    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    result.browser = { version: browser.version() };
    const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
    const page_errors = [];
    const console_errors = [];
    page.on("pageerror", (error) => page_errors.push(String(error)));
    page.on("console", (message) => {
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
        await page.goto(running.url + "/?iso=debian&mem=" + MEMORY_MIB + "&login=0", { waitUntil: "domcontentloaded" });
        result.browser.user_agent = await page.evaluate(() => navigator.userAgent);

        log("booting the Debian netinst ISO through V64Machine; waiting for the emulator…");
        await page.waitForFunction(
            () => (window.machine && window.machine.state === "running") || window.__v64Error,
            undefined,
            { timeout: PAGE_TIMEOUT_MS },
        ).catch(async (error) => {
            await read_serial();
            throw new Error(`${error.message}\npage errors: ${page_errors.join("; ")}\nserial tail:\n${tail(serial, 1500)}`);
        });

        const harness_error = await page.evaluate(() => window.__v64Error ?? null);
        assert.equal(harness_error, null, `harness boot error: ${harness_error}`);

        // Drive the ISOLINUX menu from inside the page. v64's PS/2 controller
        // receives raw set-1 make codes through the SDK; the boot menu's editor
        // (Tab) lets one kernel argument through, and Enter boots.
        log("editing the ISOLINUX entry: Tab, ` console=ttyS0,115200n8`, Enter");
        const drive = await page.evaluate(async (budgetMs) => {
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const machine = window.machine;
            const clock = { runningAt: null, installerAt: null, firstSerialAt: null };
            const attempts = [];
            const deadline = performance.now() + budgetMs + 60_000;

            // The emulator entered `running` before the guest executed BIOS;
            // this is the start of the measured boot.
            while(performance.now() < deadline && !clock.runningAt)
            {
                if(machine.state === "running") clock.runningAt = performance.now();
                else await sleep(25);
            }
            if(!clock.runningAt) return { ...clock, attempts, error: `state ${machine.state}`, serial: machine.getSerial() };

            const TAB = [0x0f];
            const ENTER = [0x1c];
            const ARGS = " console=ttyS0,115200n8";
            // Any serial byte means the kernel took our console argument: the
            // firmware/boot menu writes nothing to ttyS0. Stop editing then.
            const booted = () => machine.getSerial().length > 0;
            const reached = () => /Select a language|Choose the language to be used/.test(machine.getSerial());
            // The ISOLINUX menu can take 10-60 s to appear (it loads from the
            // Range-streamed CD), so keep trying across that window. Enter on a
            // menu that already booted is ignored by the kernel.
            const nextAttemptAt = [8_000, 14_000, 20_000, 27_000, 35_000, 44_000, 54_000, 65_000, 77_000, 90_000];
            let attempt = 0;
            let boot_menu_capture = null;

            while(performance.now() < deadline && !clock.installerAt)
            {
                const serialNow = machine.getSerial();
                if(serialNow.length && clock.firstSerialAt === null) clock.firstSerialAt = performance.now();
                if(reached()) { clock.installerAt = performance.now(); break; }
                const elapsed = performance.now() - clock.runningAt;
                if(attempt < nextAttemptAt.length && elapsed >= nextAttemptAt[attempt] && !booted())
                {
                    const at = Math.round(elapsed);
                    if(attempt === 0)
                    {
                        // The VGA menu in front of the first edit, as evidence
                        // of which boot entry the keystrokes were aimed at.
                        boot_menu_capture = machine.screenshot();
                    }
                    machine.sendScancodes(TAB);
                    await sleep(250);
                    machine.typeText(ARGS);
                    await sleep(250);
                    machine.sendScancodes(ENTER);
                    attempts.push({ at_ms: at, keys: "Tab, " + JSON.stringify(ARGS) + ", Enter" });
                    attempt++;
                    await sleep(250);
                    continue;
                }
                if(machine.state === "failed" || machine.state === "stopped") break;
                await sleep(250);
            }
            return {
                ...clock,
                attempts,
                boot_menu_capture,
                serial: machine.getSerial(),
                state: machine.state,
                stats: machine.stats(),
                bootWallMs: window.__v64BootWallMs,
            };
        }, BUDGET_MS);

        result.attempts = drive.attempts;
        result.measurements.page_boot_wall_ms = drive.bootWallMs ?? null;
        result.measurements.emulator_running_to_first_serial_ms =
            drive.firstSerialAt !== null && drive.runningAt !== null ? Math.round(drive.firstSerialAt - drive.runningAt) : null;
        result.measurements.boot_to_installer_screen_ms =
            drive.installerAt !== null ? Math.round(drive.installerAt - drive.runningAt) : null;

        if(typeof drive.boot_menu_capture === "string" && drive.boot_menu_capture.startsWith("data:image/png;base64,"))
        {
            fs.writeFileSync(BOOT_MENU_PNG, Buffer.from(drive.boot_menu_capture.split(",")[1], "base64"));
            result.proof_values.boot_menu_capture = "captured at the first key edit; see screenshots.boot_menu";
        }
        else
        {
            result.screenshots.boot_menu = null;
        }

        await read_serial();
        const screen = readable(serial);
        const language_marker = screen.includes("Select a language");
        const body_marker = screen.includes("Choose the language to be used for the installation process.");
        const ui_hint = screen.includes("<Tab> moves; <Space> selects; <Enter> activates buttons");
        const graphical_fallback = screen.includes("Framebuffer not available; disabling graphical frontend");
        result.proof_values.serial = {
            chars: serial.length,
            kernel_booted: /Linux version|Starting system log daemon/.test(serial),
            language_screen: language_marker,
            language_prompt: body_marker,
            debconf_ui_hint: ui_hint,
            graphical_frontend_disabled: graphical_fallback,
        };
        result.proof_values.installer_screen_text = language_marker
            ? screen.slice(Math.max(0, screen.lastIndexOf("Framebuffer not available") - 40)).trim()
            : null;

        // The VGA canvas at the marker. The debconf UI runs on ttyS0, so this
        // is a blank text console here; it is recorded as-is, not presented as
        // the installer screen. The language screen text is the serial log.
        // `debian-boot-menu.png` is the VGA menu the edit was sent to.
        const canvas = await page.evaluate(() => window.machine.canvasStats());
        result.measurements.canvas = canvas;
        result.proof_values.canvas = canvas;
        const canvas_png = await page.evaluate(() => window.machine.screenshot());
        assert.match(canvas_png, /^data:image\/png;base64,/, "canvas screenshot is not a PNG data URL");
        fs.writeFileSync(CANVAS_PNG, Buffer.from(canvas_png.split(",")[1], "base64"));
        await page.screenshot({ path: SCREENSHOT });

        if(drive.state !== "running" && !result.measurements.boot_to_installer_screen_ms)
        {
            throw new Error(`the machine left the running state (${drive.state}) before the installer screen`);
        }
        if(result.measurements.boot_to_installer_screen_ms === null)
        {
            // Record where it stopped instead of guessing: this is the failure
            // evidence (serial + both screenshots are already on disk).
            const phase = serial.length ? "kernel/serial output without the installer menu" : "no serial output (VGA-only boot?)";
            throw new Error(
                `the Debian installer screen was not reached in ${BUDGET_MS} ms; phase: ${phase}\n` +
                `serial tail:\n${tail(serial, 1200)}`,
            );
        }

        assert.ok(language_marker, "serial log has no `Select a language` installer screen");
        assert.ok(body_marker, "serial log is missing the language screen's debconf prompt");
        assert.ok(
            result.measurements.boot_to_installer_screen_ms <= BUDGET_MS,
            `installer screen took ${result.measurements.boot_to_installer_screen_ms} ms, budget ${BUDGET_MS} ms`,
        );

        const identity = await page.evaluate(() => ({
            state: window.machine.state,
            capabilities: window.machine.capabilities,
            stats: window.machine.stats(),
        }));
        result.machine = { state: identity.state, capabilities: identity.capabilities, stats: identity.stats };
        assert.equal(identity.capabilities.backend, "v64");
        assert.equal(identity.capabilities.guestArch, "x86_64");
        assert.equal(identity.capabilities.firmware, "bios");
        assert.equal(identity.capabilities.acpi, false);
        assert.equal(identity.capabilities.cpus, 1);
        assert.equal(identity.stats.memoryMiB, MEMORY_MIB);
        assert.equal(identity.stats.iso.size, running.debian.size);
        assert.equal(identity.stats.iso.sha256, running.debian.sha256);
        assert.equal(identity.stats.iso.sha256Verified, false, "the streamed ISO is recorded, not verified");

        const iso_range = {
            range_requests: running.stats.range_requests,
            range_status_206: running.stats.range_status[206],
            full_iso_requests: running.stats.full_iso_requests,
            iso_bytes_sent: running.stats.iso_bytes_sent,
        };
        result.proof_values.iso_range = iso_range;
        assert.ok(iso_range.range_status_206 > 0, "the Debian ISO was not streamed with HTTP Range");

        await page.evaluate(() => window.machine.stop());
        assert.equal(await page.evaluate(() => window.machine.state), "stopped");
        assert.equal(page_errors.length, 0, "page errors: " + page_errors.join("; "));
        result.proof_values.page_errors = page_errors;
        result.proof_values.console_errors = console_errors;
        result.gate = "passed";
        log(
            `installer screen in ${result.measurements.boot_to_installer_screen_ms} ms ` +
            `(${result.attempts.length} boot attempt(s)); serial ${serial.length} chars`,
        );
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
        result.serial_readable_tail = tail(readable(serial), 2500);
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
    log(result.skipped ? "SKIPPED" : "GATE PASSED (installer screen, not an installation)");
    log("results: " + path.relative(REPO_ROOT, RESULT_JSON));
}
catch(error)
{
    console.error("[v64-debian] GATE FAILED: " + (error && error.message || error));
    console.error("[v64-debian] evidence: " + path.relative(REPO_ROOT, RESULT_JSON));
    process.exitCode = 1;
}
