// Browser harness for the v64 SDK proof.
//
// It is deliberately thin: the pinned v64 build is loaded by harness.html and
// this module only calls the package's public API. Boot, login, serial replay,
// exec, canvas access and stats all go through V64Machine. The Playwright proof
// waits for window.machine and then drives it.
import { V64Machine } from "/sdk/index.js";

const status = document.getElementById("status");
const container = document.getElementById("screen_container");
const params = new URLSearchParams(location.search);

function set_status(text)
{
    if(status) status.textContent = text;
}

function record_progress(progress)
{
    window.__v64Progress = progress;
    set_status(`${progress.stage}: ${progress.message || ""} (${Math.round(progress.elapsedMs)} ms)`);
}

async function main()
{
    const response = await fetch("/meta.json", { cache: "no-store" });
    if(!response.ok) throw new Error(`/meta.json: HTTP ${response.status}; run \`pnpm setup:v64\``);
    const meta = await response.json();
    window.v64Meta = meta;

    const start = async () =>
    {
        const began = performance.now();
        set_status("booting the pinned Alpine x86_64 ISO through v64…");
        const machine = await V64Machine.boot({
            // Explicit source instead of "cached" so the proof records the size
            // and hash that the setup script verified.
            iso: {
                url: "/image/alpine.iso",
                size: meta.iso.size,
                sha256: meta.iso.sha256,
                name: meta.iso.name,
            },
            memoryMiB: 512,
            cpus: 1,
            display: { width: 1024, height: 768 },
            screenContainer: container,
            onProgress: record_progress,
        });
        window.machine = machine;
        window.__v64BootWallMs = Math.round(performance.now() - began);
        set_status(`running · v64 ${meta.v64.commit.slice(0, 12)} · ${meta.iso.name}`);
        return machine;
    };

    window.startV64 = start;
    if(params.get("boot") === "0")
    {
        set_status("idle: call window.startV64() to boot");
        return;
    }
    await start();
}

main().catch(error =>
{
    window.__v64Error = String(error && error.stack || error);
    set_status("v64 failed: " + window.__v64Error);
    console.error("v64 SDK harness:", error);
});
