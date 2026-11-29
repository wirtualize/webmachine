#!/usr/bin/env node
// Real TPM 2.0 proof for the v64 SDK: the package boots Alpine's LTS image
// with `tpm: true` (the virt kernel has no CONFIG_TCG_TPM), logs in on the
// serial console and reads the guest's own TPM device.
//
//   pnpm setup:v64 -- --tpm      # fetch the LTS ISO and build the plugin
//   pnpm setup:v64-demo          # stage the build, ISO and manifest
//   pnpm test:v64-tpm            # this proof (SeaBIOS + ACPI)
//   pnpm test:v64-tpm-uefi       # the same proof on OVMF (q35 + ACPI)
//
// V64_TPM_FIRMWARE=uefi selects OVMF instead of SeaBIOS. Both configurations
// pass; the default (BIOS + ACPI) is the one v64's own tests/tpm/linux_tpm.mjs
// uses, and OVMF takes about 10 s longer because it boots the synchronous ISO.
//
// The proof fails unless /sys/class/tpm/tpm0 exists, the driver is tpm_crb,
// tpm_version_major is 2, the device HID is MSFT0101, the hwrng lists the
// TPM, a TPM2_GetRandom command through /dev/tpm0 is a valid response, and
// the firmware's event log and PCR 0 are readable.
//
// No budget is asserted: this is full-system emulation on a shared host, and
// the measured BIOS boot has varied from 229 s upward. A timeout is a test
// error, not a performance claim.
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
const RESULT_JSON = path.join(RESULT_DIR, "tpm.json");
const SERIAL_LOG = path.join(RESULT_DIR, "tpm-serial.txt");
const PUBLIC = path.join(REPO_ROOT, "apps/web/public/v64");
const CACHE = path.join(REPO_ROOT, "experiments/v64/.cache");

function envInt(name, fallback)
{
    const value = process.env[name];
    if(value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if(!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
    return Math.round(parsed);
}

const FIRMWARE = process.env.V64_TPM_FIRMWARE === "uefi" ? "uefi" : "bios";
const BOOT_TIMEOUT_MS = envInt("V64_TPM_BOOT_TIMEOUT_MS", 900_000);
const COMMAND_TIMEOUT_MS = envInt("V64_TPM_COMMAND_TIMEOUT_MS", 180_000);

const result = {
    schema: 1,
    proof: "v64-tpm2-alpine-x86_64",
    started_at: new Date().toISOString(),
    finished_at: null,
    gate: "failed",
    skipped: false,
    failure: null,
    configuration: {
        firmware: FIRMWARE,
        acpi: true,
        tpm: "2.0 (CRB)",
        memoryMiB: 512,
        iso: "alpine-standard-3.24.0-x86_64.iso",
        boot_timeout_ms: BOOT_TIMEOUT_MS,
    },
    proof_values: {},
    measurements: {},
    machine: null,
    artifacts: null,
    browser: null,
    serial_tail: null,
};

function log(message)
{
    console.log("[v64-tpm] " + message);
}

function tail(text, length = 4000)
{
    return text.length > length ? text.slice(-length) : text;
}

function missingAssets()
{
    const required = [
        path.join(PUBLIC, "build/v86-tpm.js"),
        path.join(PUBLIC, "build/libtpms.wasm"),
        path.join(CACHE, "images/alpine-standard-3.24.0-x86_64.iso"),
    ];
    return required.filter(file => !fs.existsSync(file)).map(file => path.relative(REPO_ROOT, file));
}

async function main()
{
    fs.mkdirSync(RESULT_DIR, { recursive: true });
    if(!fs.existsSync(path.join(DIST_DIR, "index.js")))
    {
        throw new Error(`missing ${path.join(DIST_DIR, "index.js")}: run \`pnpm build\` first`);
    }
    const missing = missingAssets();
    if(missing.length)
    {
        result.gate = "skipped";
        result.skipped = true;
        result.failure = "TPM assets are not staged: " + missing.join(", ");
        log("SKIPPED: " + result.failure);
        log("run `pnpm setup:v64 -- --tpm` then `pnpm setup:v64-demo`");
        return;
    }

    const running = await startV64HarnessServer();
    result.artifacts = running.artifacts;
    const query = "?tpm=1&acpi=1&iso=lts" + (FIRMWARE === "uefi" ? "&firmware=uefi" : "");
    log(`serving ${running.url}/ (${result.artifacts.tpm_iso?.name ?? "LTS ISO"}); firmware ${FIRMWARE}`);
    log("booting with a TPM 2.0; this is a full-system boot, not a unit test");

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
    const read_serial = async () => {
        serial = await page.evaluate(() => window.machine ? window.machine.getSerial() : "").catch(() => serial);
        return serial;
    };

    try
    {
        await page.goto(running.url + "/" + query, { waitUntil: "domcontentloaded" });
        result.browser.user_agent = await page.evaluate(() => navigator.userAgent);
        await page.waitForFunction(
            () => (window.machine && (window.machine.state === "running" || window.machine.state === "failed")) || window.__v64Error,
            undefined,
            { timeout: BOOT_TIMEOUT_MS, polling: 500 },
        ).catch(error => {
            throw new Error(`${error.message}\nprogress: ${JSON.stringify(result.machine?.progress ?? null)}\nserial tail:\n${tail(serial, 2500)}`);
        });

        const harness_error = await page.evaluate(() => window.__v64Error ?? null);
        assert.equal(harness_error, null, `harness boot error: ${harness_error}`);

        const identity = await page.evaluate(() => ({
            state: window.machine.state,
            capabilities: window.machine.capabilities,
            stats: window.machine.stats(),
            progress: window.__v64Progress ?? null,
        }));
        result.machine = {
            state: identity.state,
            capabilities: identity.capabilities,
            stats: identity.stats,
            progress: identity.progress,
        };
        assert.equal(identity.state, "running", "the machine did not reach running");
        assert.equal(identity.capabilities.tpm, true, "the SDK did not report a TPM");
        assert.equal(identity.capabilities.acpi, true, "the TPM requires ACPI");
        assert.equal(identity.capabilities.firmware, FIRMWARE);
        result.measurements.boot_ms = identity.stats.boot.bootMs;
        result.measurements.load_ms = identity.stats.boot.loadMs;
        result.measurements.start_to_login_ms = identity.stats.boot.startToLoginMs;
        log(`running after ${(identity.stats.boot.bootMs / 1000).toFixed(1)} s (load ${identity.stats.boot.loadMs.toFixed(1)} ms)`);

        // (1) The guest's own device and driver. The LTS kernel binds
        // tpm_crb to the ACPI MSFT0101 device and registers /dev/tpm0.
        const device = await page.evaluate((timeout) => window.machine.exec("sh", ["-c",
            "for i in $(seq 60); do [ -e /dev/tpm0 ] && break; modprobe tpm_crb 2>/dev/null; sleep 1; done; " +
            "echo VERSION=$(cat /sys/class/tpm/tpm0/tpm_version_major); " +
            "echo DRIVER=$(basename $(readlink /sys/class/tpm/tpm0/device/driver)); " +
            "echo HID=$(cat /sys/class/tpm/tpm0/device/hid 2>/dev/null); " +
            "echo HWRNG=$(cat /sys/class/misc/hw_random/rng_available 2>/dev/null)",
        ], { timeoutMs: timeout }), COMMAND_TIMEOUT_MS);
        assert.equal(device.exitCode, 0, "the TPM probe failed: " + device.stdout);
        const fields = Object.fromEntries(device.stdout.trim().split("\n")
            .map(line => line.match(/^([A-Z]+)=(.*)$/)).filter(Boolean).map(match => [match[1], match[2]]));
        result.proof_values.device = fields;
        assert.equal(fields.VERSION, "2", "tpm_version_major is not 2: " + device.stdout);
        assert.equal(fields.DRIVER, "tpm_crb", "the driver is not tpm_crb: " + device.stdout);
        assert.equal(fields.HID, "MSFT0101", "the ACPI HID is not MSFT0101: " + device.stdout);
        assert.match(fields.HWRNG ?? "", /tpm-rng-0/, "the TPM is not an hwrng source: " + device.stdout);
        log(`device: TPM ${fields.VERSION}, ${fields.DRIVER}, ${fields.HID}, hwrng ${fields.HWRNG}`);

        // (2) A real TPM command: TPM2_GetRandom (0x17b), 16 bytes, through
        // the same /dev/tpm0 file-descriptor dance v64's test uses.
        const request = Buffer.from("8001 00000000 0000017b 0010".replace(/ /g, ""), "hex");
        request.writeUInt32BE(request.length, 2);
        const escaped = Array.from(request, byte => "\\" + byte.toString(8).padStart(3, "0")).join("");
        const random = await page.evaluate(([bytes, timeout]) => window.machine.exec("sh", ["-c",
            "exec 3<>/dev/tpm0; printf '" + bytes + "' >&3; dd bs=4096 count=1 <&3 2>/dev/null | od -An -v -tx1 | tr -d ' \\n'; exec 3>&-",
        ], { timeoutMs: timeout }), [escaped, COMMAND_TIMEOUT_MS]);
        assert.equal(random.exitCode, 0, "GetRandom failed: " + random.stdout);
        const response = random.stdout.trim().toLowerCase();
        result.proof_values.get_random = response;
        assert.match(response, /^80010000001c000000000010[0-9a-f]{32}$/, "unexpected GetRandom response: " + response);
        log(`GetRandom: ${response.length} hex chars, 16 random bytes`);

        // (3) The firmware measured the boot: its event log exists and PCR 0
        // reads as a SHA-256 digest (the log itself is not replayed here; v64's
        // tests/tpm/linux_tpm.mjs covers the replay).
        const measurements = await page.evaluate((timeout) => window.machine.exec("sh", ["-c",
            "echo LOG=$(wc -c < /sys/kernel/security/tpm0/binary_bios_measurements 2>/dev/null || echo 0); " +
            "echo PCR0=$(cat /sys/class/tpm/tpm0/pcr-sha256/0)",
        ], { timeoutMs: timeout }), COMMAND_TIMEOUT_MS);
        assert.equal(measurements.exitCode, 0, "measurement probe failed: " + measurements.stdout);
        const log_bytes = Number(/^LOG=(\d+)$/m.exec(measurements.stdout)?.[1] ?? 0);
        const pcr0 = (/^PCR0=([0-9a-fA-F]+)$/m.exec(measurements.stdout)?.[1] ?? "").toLowerCase();
        result.proof_values.event_log_bytes = log_bytes;
        result.proof_values.pcr0_sha256 = pcr0;
        assert.ok(log_bytes > 0, "the firmware event log is empty: " + measurements.stdout);
        assert.match(pcr0, /^[0-9a-f]{64}$/, "PCR 0 is not a SHA-256 digest: " + measurements.stdout);
        log(`firmware event log: ${log_bytes} bytes; PCR 0 ${pcr0.slice(0, 16)}…`);

        await read_serial();
        result.proof_values.serial = {
            chars: serial.length,
            login_prompt: serial.includes("localhost login:"),
            tpm_line: serial.includes("tpm"),
        };
        assert.ok(serial.length > 1000, "serial transcript is unexpectedly short");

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
    log(result.skipped ? "SKIPPED" : "GATE PASSED");
    log("results: " + path.relative(REPO_ROOT, RESULT_JSON));
}
catch(error)
{
    console.error("[v64-tpm] GATE FAILED: " + (error && error.message || error));
    console.error("[v64-tpm] evidence: " + path.relative(REPO_ROOT, RESULT_JSON));
    process.exitCode = 1;
}
