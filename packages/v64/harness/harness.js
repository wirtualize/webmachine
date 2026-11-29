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
        const firmware = params.get("firmware") === "uefi" ? "uefi" : "bios";
        const tpm = params.get("tpm") === "1";
        const secureBoot = params.get("secureboot") === "1";
        // The LTS image (Alpine's standard ISO) is the TPM-capable one: the
        // virt kernel is built without CONFIG_TCG_TPM.
        const useLts = params.get("iso") === "lts";
        const useDebian = params.get("iso") === "debian";
        const image = useLts ? meta.tpm_iso : useDebian ? meta.debian : meta.iso;
        if(!image) throw new Error(useDebian
            ? "the Debian ISO is not staged; run `pnpm setup:v64-debian`"
            : useLts
                ? "the LTS ISO is not staged; run `pnpm setup:v64 -- --tpm`"
                : "the ISO metadata is missing from /meta.json; run `pnpm setup:v64`");
        const memoryMiB = Number(params.get("mem")) || (firmware === "uefi" ? 768 : 512);
        const diskMiB = Number(params.get("disk")) || 0;
        // `?net=wisp&wisp=wisp://127.0.0.1:6001` attaches the e1000 and the
        // Wisp adapter. Without it the machine keeps `network: "none"`.
        const network = params.get("net") === "wisp" ? "wisp" : "none";
        const wispUrl = params.get("wisp") ?? undefined;
        // The experiment cache records the e1000 plugin digest; passing it as
        // a pin makes the SDK verify the exact bytes before v64 loads them.
        const netAdapterSha256 = meta.artifacts?.["build/v86-e1000.js"]?.sha256;
        // An installer has no login prompt. `?login=0` enters `running` as
        // soon as the emulator starts so the proof can drive the boot loader
        // and the installer UI itself.
        const waitForLogin = params.get("login") !== "0";
        const isoUrl = useLts
            ? "/image/alpine-standard.iso"
            : useDebian
                ? "/image/debian.iso"
                : "/image/alpine.iso";
        set_status(`booting ${image.name} through v64 (${firmware}${tpm ? " + TPM 2.0" : ""})…`);
        const machine = new V64Machine({
            // Explicit source instead of "cached" so the proof records the size
            // and hash that the setup script verified.
            iso: {
                url: isoUrl,
                size: image.size,
                sha256: image.sha256,
                name: image.name,
            },
            memoryMiB,
            cpus: 1,
            firmware,
            secureBoot,
            tpm,
            waitForLogin,
            network,
            ...(wispUrl ? { wispUrl } : {}),
            ...(netAdapterSha256
                ? { artifacts: { netAdapterSha256 } }
                : {}),
            ...(diskMiB > 0 ? { disk: { sizeMiB: diskMiB } } : {}),
            ...(firmware === "uefi" || tpm ? { acpi: true } : {}),
            display: { width: 1024, height: 768 },
            screenContainer: container,
            onProgress: record_progress,
        });
        // Expose the instance while it boots too: a slow firmware stage must
        // not look like a missing page, and proofs can read progress/serial.
        window.machine = machine;
        await machine.start();
        window.__v64BootWallMs = Math.round(performance.now() - began);
        set_status(`running · v64 ${meta.v64.commit.slice(0, 12)} · ${image.name}`);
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
