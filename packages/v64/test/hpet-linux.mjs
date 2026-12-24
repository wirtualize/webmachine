#!/usr/bin/env node
// Paired Linux measurement of patches/v64/0001: the same Alpine boot with the
// unpatched pin's libv86.js and with the patched one, on the SDK's default
// machine (i440fx, no ACPI, hence no HPET) and on Q35 + ACPI (HPET present).
//
//   pnpm build && pnpm setup:v64
//   WM_V64_BASELINE_LIBV86=/path/to/unpatched/libv86.js node packages/v64/test/hpet-linux.mjs
//
// The baseline is `make build/libv86.js` in a clean checkout of the pin. Only
// that file differs between the arms (the patch is JavaScript; v86.wasm is the
// same). Arms alternate order every round so host load falls on both. Writes
// packages/v64/results/hpet-linux.json after every boot; a failed boot is
// recorded there and fails the run at the end. WM_V64_ROUNDS (default 3) and
// WM_V64_MACHINES (default "q35,default") narrow a run. WM_V64_ROUND=n runs
// only pair n and adds it to the file (n = 0 starts a new one), so a shared
// host can be locked one pair at a time.
//
// Wall boot time follows host load, so the emulating renderer's CPU time is
// recorded too (one fresh browser per boot). The default machine has no HPET:
// both arms execute the same code there, which shows the noise floor.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

import { startV64HarnessServer } from "../harness/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");
const PATCHED = path.join(ROOT, "experiments/v64/.cache/v64/build/libv86.js");
const RESULT = path.join(HERE, "../results/hpet-linux.json");
const BASELINE = process.env.WM_V64_BASELINE_LIBV86;
const ONLY = process.env.WM_V64_ROUND === undefined ? null : Number(process.env.WM_V64_ROUND);
const ROUNDS = ONLY === null
    ? Array.from({ length: Number(process.env.WM_V64_ROUNDS || 3) }, (_, i) => i)
    : [ONLY];
const MACHINES = (process.env.WM_V64_MACHINES || "q35,default").split(",");
const SPECS = { default: {}, q35: { machineType: "q35", acpi: true } };
const BLOCK_ID = { unpatched: "0x8086a201", patched: "0x80862201" };

assert.ok(BASELINE && fs.existsSync(BASELINE), "set WM_V64_BASELINE_LIBV86 to an unpatched libv86.js");
const bundles = { unpatched: fs.readFileSync(BASELINE), patched: fs.readFileSync(PATCHED) };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
assert.notEqual(digest(bundles.unpatched), digest(bundles.patched), "both arms have the same libv86.js");

const GUEST = {
    dmesg: "dmesg | grep -iE 'hpet|clocksource|clockevent|tsc|INT_SRC_OVR|\\.\\.TIMER|timer' || true",
    clocksource: "cd /sys/devices/system/clocksource/clocksource0 && cat current_clocksource available_clocksource",
    interrupts: "grep -E 'CPU0|timer|rtc|hpet|LOC' /proc/interrupts",
    // the patch moves the RTC alarm from the HPET-emulated IRQ 8 to the RTC's
    // own: set one three seconds out and count IRQ 8 around it
    rtc_alarm: `irq8() { awk '$1 == "8:" { print $2 }' /proc/interrupts; }; cd /sys/class/rtc/rtc0; ` +
        `echo 0 > wakealarm; before=$(irq8); echo +3 > wakealarm; sleep 8; echo "irq8 $before $(irq8) pending=$(cat wakealarm)"`,
    errors: "dmesg | grep -iE 'unstable|lost .*interrupt|stall|soft lockup|MP-BIOS|IO-APIC.*(fail|not work)' || true",
};

/** CPU seconds used so far by the browser's renderer processes */
async function renderer_cpu_s(session)
{
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    return processInfo.filter(info => info.type === "renderer").reduce((sum, info) => sum + info.cpuTime, 0);
}

async function boot(browser, url, iso, arm, machine)
{
    const session = await browser.newBrowserCDPSession();
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    await page.route("**/v64/build/libv86.js", route =>
        route.fulfill({
            body: bundles[arm],
            contentType: "text/javascript",
            headers: { "Cross-Origin-Resource-Policy": "same-origin" },
        }));
    const load_before = os.loadavg()[0];
    try
    {
        await page.goto(url + "/?boot=0", { waitUntil: "load" });
        const booted = await page.evaluate(async ({ spec, iso }) => {
            const { V64Machine } = await import("/sdk/index.js");
            window.machine = await V64Machine.boot({
                iso: { url: "/image/alpine.iso", size: iso.size, name: iso.name },
                memoryMiB: 512,
                screenContainer: document.getElementById("screen_container"),
                bootTimeoutMs: 900_000,
                ...spec,
            });
            return window.machine.stats().boot;
        }, { spec: SPECS[machine], iso });
        const boot_cpu_s = Math.round(await renderer_cpu_s(session));

        const exec = command => page.evaluate(
            line => window.machine.exec("sh", ["-c", line], { timeoutMs: 120_000 }), command);
        const guest = {};
        for(const [name, command] of Object.entries(GUEST))
        {
            const result = await exec(command);
            assert.equal(result.exitCode, 0, `${name}: ${result.stdout}`);
            guest[name] = result.stdout.trim().split("\n").filter(Boolean);
        }
        // a timer sanity check: five guest seconds, on the host's clock
        const began = Date.now();
        assert.equal((await exec("sleep 5")).exitCode, 0);
        const sleep_host_ms = Date.now() - began;
        await page.evaluate(() => window.machine.stop());
        return { boot_ms: Math.round(booted.bootMs), boot_cpu_s, load_before, load_after: os.loadavg()[0], sleep_host_ms, guest };
    }
    finally
    {
        await page.close();
    }
}

function spread(values)
{
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return {
        runs: values,
        min: sorted[0],
        median: sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2),
        max: sorted.at(-1),
    };
}

const server = await startV64HarnessServer();
const libv86 = Object.fromEntries(Object.entries(bundles).map(([arm, bytes]) => [arm, digest(bytes)]));
let report = {
    schema: 1,
    measured_at: new Date().toISOString(),
    host: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, chromium: null },
    libv86,
    failures: [],
    machines: {},
};
if(ONLY > 0)
{
    report = JSON.parse(fs.readFileSync(RESULT, "utf8"));
    assert.deepEqual(report.libv86, libv86, "the earlier pairs measured other builds");
}
try
{
    for(const machine of MACHINES)
    {
        const runs = report.machines[machine]?.runs ?? { unpatched: [], patched: [] };
        for(const round of ROUNDS)
        {
            for(const arm of round % 2 ? ["patched", "unpatched"] : ["unpatched", "patched"])
            {
                const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
                report.host.chromium = browser.version();
                try
                {
                    const run = await boot(browser, server.url, server.artifacts.iso, arm, machine);
                    const table = run.guest.dmesg.find(line => /ACPI: HPET id:/.test(line));
                    if(machine === "q35") assert.ok(table?.includes(BLOCK_ID[arm]), `${arm}: HPET table line ${table}`);
                    else assert.equal(table, undefined, "the i440fx machine has no HPET");
                    const [, before, after, pending] = run.guest.rtc_alarm.at(-1).match(/^irq8 (\d+) (\d+) pending=(.*)$/);
                    assert.ok(Number(after) > Number(before) && pending === "",
                        `${arm}: the RTC alarm did not fire (${run.guest.rtc_alarm.at(-1)})`);
                    runs[arm].push({ round, ...run });
                    console.log(`[hpet-linux] ${machine} ${arm} #${round}: boot ${run.boot_ms} ms, ` +
                        `${run.boot_cpu_s} CPU s, clocksource ${run.guest.clocksource[0]}, ` +
                        `sleep 5 took ${run.sleep_host_ms} ms, load ${run.load_before.toFixed(1)}`);
                }
                catch(error)
                {
                    const message = String(error.message).split("\n")[0];
                    report.failures.push({ machine, arm, round, load: os.loadavg()[0], message });
                    console.log(`[hpet-linux] ${machine} ${arm} #${round} FAILED: ${message}`);
                    process.exitCode = 1;
                }
                finally
                {
                    await browser.close();
                }
                report.machines[machine] = {
                    spec: SPECS[machine],
                    boot_ms: Object.fromEntries(Object.entries(runs).map(([name, list]) => [name, spread(list.map(run => run.boot_ms))])),
                    boot_cpu_s: Object.fromEntries(Object.entries(runs).map(([name, list]) => [name, spread(list.map(run => run.boot_cpu_s))])),
                    runs,
                };
                fs.writeFileSync(RESULT, JSON.stringify(report, null, 2) + "\n");
            }
        }
    }
}
finally
{
    await server.close();
}
console.log("[hpet-linux] wrote " + path.relative(ROOT, RESULT));
