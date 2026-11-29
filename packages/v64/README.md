# @wirtualize/webmachine-v64

Experimental full-system x86-64 backend for Wirtualize WebMachine. It boots a
real Alpine Linux x86_64 live ISO in the browser through the pinned
[v64](https://github.com/speedyHKjournalist/v64) emulator and exposes the
package's own lifecycle, serial console, serial-shell `exec`, VGA text canvas
and stats. Nothing here is a mock: the proof boots SeaBIOS or OVMF and the
guest kernel, runs commands inside Alpine, reads the guest's own exit statuses
and captures the live VGA canvas.

Status: Stage 1 SDK MVP, 2026-11-29. It is not integrated into
`@wirtualize/webmachine` or the shared `Machine` contract. A separate browser
lab page, `/v64.html`, uses the package directly.

## Install

```sh
npm install @wirtualize/webmachine-v64
```

This package is **browser-only** and ships no emulator or guest media. Load the
pinned v64 browser bundle as a classic script before the SDK module, and serve
the pinned `v86.wasm`, VGA adapter, BIOS/OVMF files and ISO yourself:

```html
<script src="/v64/build/libv86.js"></script>
<script type="module">
  import { V64Machine } from "@wirtualize/webmachine-v64";
  const machine = await V64Machine.boot({
    iso: {
      url: "/v64/alpine.iso",
      size: 69_206_016,
      sha256: "6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102",
      // verify: true downloads + hashes the 66 MiB image before boot.
    },
    artifacts: {
      wasmUrl: "/v64/build/v86.wasm",
      wasmSha256: "1325eeb2807a710de3397a5963a54482fdaef8446eb61f9e68845ada0bb7284d",
      graphicsAdapterUrl: "/v64/build/v86-bochs-vga.js",
      graphicsAdapterSha256: "ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984",
      biosUrl: "/v64/bios/seabios.bin",
      biosSha256: "73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98",
      vgaBiosUrl: "/v64/bios/vgabios.bin",
      vgaBiosSha256: "a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880",
    },
    requireIntegrity: true, // refuse a boot without these pins
    memoryMiB: 512,
  });
</script>
```

The artifact URLs and their SHA-256 pins are listed below; `pnpm setup:v64`
builds and verifies them in this repository. No v64 source, wasm, firmware or
ISO is published in this npm package. Hosting headers, MIME types and caching
for these assets are in
[`docs/embedding.md`](https://github.com/wirtualize/webmachine/blob/main/docs/embedding.md).

## API

```ts
import { V64Machine } from "@wirtualize/webmachine-v64";

const machine = await V64Machine.boot({
  // Omit `iso` to use the experiment's cached /meta.json + /image/alpine.iso.
  iso: { url: "/image/alpine.iso", size: 69_206_016 },
  memoryMiB: 512,          // default 512
  cpus: 1,                 // 1-8; more than one forces ACPI (the lab boots 1)
  firmware: "bios",        // "uefi" swaps SeaBIOS for OVMF (q35 + ACPI)
  tpm: true,               // TPM 2.0; needs acpi: true
  secureBoot: true,        // OVMF Secure Boot + Microsoft keys; UEFI/q35 only
  display: { width: 1024, height: 768 },
});

machine.onOutput((chunk) => process.stdout.write(chunk));
machine.write("echo CONSOLE-$((6*7))\n");

const uname = await machine.exec("uname", ["-m"]);
// uname.stdout.trim() === "x86_64", uname.exitCode === 0

const arithmetic = await machine.exec("sh", ["-c", "echo X86-$((6*7))"]);
// arithmetic.stdout.trim() === "X86-42"

const failed = await machine.exec("sh", ["-c", "exit 7"]);
// failed.exitCode === 7

console.log(machine.stats().boot.bootMs, machine.getSerial().length);
const png = machine.screenshot();       // data:image/png;base64,...
await machine.stop();
```

The constructor is public too:

```ts
const machine = new V64Machine({ memoryMiB: 512 });
await machine.start();
```

Lifecycle: `state` is `created → booting → running → stopping → stopped |
failed`; `booted` is true only while running; `stopped` covers a clean stop or
a failure; `start()` and `stop()` are idempotent only where documented.
`V64Machine.boot(spec)` is the convenience form.

| Method / property | Meaning |
| --- | --- |
| `onOutput(listener)` | Future serial chunks; returns an unsubscribe function |
| `write(data)` | Write to the guest's first serial port |
| `getSerial()` / `consoleText()` | Bounded 256 KiB replay buffer |
| `exec(file, args, {timeoutMs})` | Serial-shell command with marker framing |
| `stats()` | State, uptime, boot timings, serial/exec counters, ISO, canvas size |
| `canvasStats()` | Width, height, lit pixels and colour count of the live VGA canvas |
| `screenshot()` / `frame()` | PNG data URL / copied RGBA frame |
| `typeText()` / `sendScancodes()` | Raw pass-through to v64's PS/2 keyboard (not in the gate) |
| `capabilities` | Honest static capability report |

### `exec` is honest, with limits

There is no guest agent in this MVP. `exec` types one ordinary shell line on the
serial console:

```sh
printf '\n__WM_BEGIN_<token>__\n'
( <quoted argv> ) 2>&1
__wm_status=$?
printf '\n__WM_END_<token>__:%s\n' "$__wm_status"
```

It waits for the end marker, parses the status, rejects on timeout or emulator
failure, and serialises concurrent calls so two commands cannot interleave.
Tokens are random and must be alone on a line, so the echoed command cannot be
mistaken for output. Consequences:

- stderr is merged into `stdout` (`2>&1`); there is no separate stderr stream;
- there is no stdin, PTY, signal or binary-output API;
- a command that waits for input will hit the timeout; on timeout the SDK sends
  Ctrl-C best-effort, but a command that ignores it can still affect later
  calls;
- output larger than 4 MiB in one call is rejected;
- the guest must have a shell prompt (`autoLogin: true`, default `root`);
- one `V64Machine` instance boots once. `stop()` is final for that instance;
  create a new one to boot again. This prevents a stale replay buffer from
  looking like a fresh login.

The default login prompt is `localhost login:` and the default shell prompt is
`localhost:~#`, matching the Alpine virt ISO. Pass `loginPrompt`, `shellPrompt`,
`loginUser` or `autoLogin: false` for another image.

### Capabilities

```json
{
  "backend": "v64",
  "guestArch": "x86_64",
  "execution": "full-system-emulation",
  "smp": false,
  "cpus": 1,
  "display": ["text-vga"],
  "persistence": [],
  "acpi": false,
  "firmware": "bios",
  "secureBoot": false,
  "tpm": false,
  "network": [],
  "audio": false,
  "snapshots": false,
  "pty": false,
  "exec": true,
  "runtimeResize": false
}
```

## Run the proof

Prerequisites: Node >= 24, pnpm, Chromium for Playwright, and a built/cached v64
tree. If `experiments/v64/.cache/` is absent, `pnpm setup:v64` clones the pinned
commit, builds the release Wasm/bundle and downloads + SHA-256 checks the ISO
(Rust `wasm32-unknown-unknown`, make, cc and Java are required). If the cache is
present, `-- --no-iso` only validates and records it.

```sh
pnpm install
pnpm setup:v64 -- --no-iso     # or: pnpm setup:v64
pnpm build
pnpm test:v64-sdk
```

`pnpm test:v64-sdk` runs `packages/v64/test/x86-sdk.mjs`: a headless Chromium
Playwright proof against the package's harness and server. It writes:

| Path | Contents |
| --- | --- |
| `packages/v64/results/latest.json` | gate, proof values, timings, capabilities, artifact hashes, serial tail |
| `packages/v64/results/canvas.png` | raw 1024×768 VGA canvas |
| `packages/v64/results/screenshot.png` | full page |
| `packages/v64/results/serial.txt` | complete serial transcript |

The gate fails if `uname -m` is not exactly `x86_64`, if
`echo X86-$((6*7))` is not exactly `X86-42`, if `exit 7` is not parsed as 7, if
the console API does not see a live command result, if the canvas is blank, if
the ISO is not Range-streamed, if the page reports an error, or if the measured
SDK boot exceeds the declared budget.

### Boot budget and timeouts

| Variable | Default | Purpose |
| --- | ---: | --- |
| `V64_BOOT_BUDGET_MS` | 180 000 | Hard assertion on SDK boot (start → shell prompt) |
| `V64_BOOT_TIMEOUT_MS` | 300 000 | Emulator load and boot-to-login timeout |
| `V64_COMMAND_TIMEOUT_MS` | 120 000 | Default per-`exec` timeout |
| page timeout | budget + 60 000 | Playwright wait for `window.machine.state === "running"` |

The spike measured 52.2–52.4 s from emulator start to login on an idle host.
The SDK proof measured **69.1–77.0 s across four runs** on the same shared
development host (Chromium 159.0.8154.6), so the 180 s budget is deliberately
generous rather than a claim that boot is always sub-minute. CI needs a declared
machine class and this budget; do not read the 52 s spike as a guarantee.

### Manual harness

```sh
pnpm build
node packages/v64/harness/server.mjs
# open the printed http://127.0.0.1:<port>/
# or /?boot=0 and call window.startV64() from the console
```

The package server reuses `experiments/v64/server.mjs`, which serves the pinned
build, BIOS, `/meta.json` and the ISO with HTTP Range support. `pnpm build` must
have produced `packages/v64/dist/` first.

## Measured run (2026-11-28)

Committed evidence: `packages/v64/results/latest.json`.

| Metric | Result |
| --- | ---: |
| SDK boot (emulator start → serial shell ready) | **69.1–77.0 s** (four runs) |
| Page load → running | 69.3–77.2 s |
| v64 load (construct → `emulator-loaded`) | 0.12–0.25 s |
| Start → login prompt | 68.6–76.6 s |
| Login prompt → shell prompt | 0.38–0.83 s |
| `exec("uname", ["-m"])` | 0.43–0.86 s, exit 0, `x86_64` |
| `exec("sh", ["-c", "echo X86-$((6*7))"])` | 0.10–0.26 s, exit 0, `X86-42` |
| `exec("sh", ["-c", "exit 7"])` | 0.07–0.12 s, exit 7 |
| VGA canvas | 1024×768, 29 199 lit pixels, 4 colours |
| ISO streaming | 656 HTTP `206` responses, 51 628 032 bytes, 0 whole-file fetches |

Boot is SeaBIOS + the Alpine kernel + initramfs + userspace. It is not
comparable to Unkernel's ~0.13 s unikernel boot. Host load changes the number;
the proof asserts the declared budget, not a fixed duration.

## Pinned artifacts

`experiments/v64/.cache/` is gitignored. `pnpm setup:v64` checks out and builds
the exact commit and verifies the ISO digest.

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `build/v86.wasm` | 2 941 336 | `1325eeb2807a710de3397a5963a54482fdaef8446eb61f9e68845ada0bb7284d` |
| `build/libv86.js` | 957 632 | `e92ecd48c2fd7e4dcfb179864a285dca057193c8e24d46b4ea39cad8066ab2b0` |
| `build/v86-bochs-vga.js` | 44 376 | `ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984` |
| `build/v86-tpm.js` | 10 071 | `1362cd21d22cc2097b34140ca45d0499cc5264e96b5285ad1ec54298fd61d1f1` |
| `build/libtpms.wasm` | 2 127 439 | `90be68ea3cb48371fa70bcbe52f06e482f9939165e20ac5dd5feacd8c2bc2f5f` |
| `bios/seabios.bin` | 131 072 | `73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98` |
| `bios/vgabios.bin` | 36 352 | `a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880` |
| `bios/ovmf-code.fd` | 3 653 632 | `33090cc07675baa5190d9f1e84bf5176b33bcbfa9bacac522961150cdb6dbb2a` |
| `bios/ovmf-vars.fd` | 540 672 | `5d2ac383371b408398accee7ec27c8c09ea5b74a0de0ceea6513388b15be5d1e` |
| `bios/ovmf-secure-code.fd` | 3 653 632 | `32807682a9e5c0e2d192ecb6077941d4be8bcfa6b9cd6e60830c3a9f48c0555a` |
| `bios/ovmf-vars-ms.fd` | 540 672 | `939b65c9cde1c802fa5fee66c76e83b9da3ad0bc27c17d03a9a6da9f710e6253` |
| `alpine-virt-3.24.0-x86_64.iso` | 69 206 016 | `6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102` |
| `alpine-standard-3.24.0-x86_64.iso` (TPM) | 369 098 752 | `9f8bf67c1604381bf056f907d77adaf301fad9cc7b9e1fb73660c1b66f3ebd9f` |

v64 commit: `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`.

## Artifact integrity

The SDK fetches and hashes every small artifact the selected firmware/TPM path
uses **before** it constructs v64. A recorded digest that does not match throws
`V64IntegrityError` naming the artifact, and the guest never starts. An absent
digest is not a failure by default: it is reported as unverified. Set
`requireIntegrity: true` to refuse a boot unless every small artifact has a
matching pin.

| Artifact option | Pin | How the verified bytes reach v64 |
| --- | --- | --- |
| `wasmUrl` | `wasmSha256` | `blob:` URL from the hashed bytes (`wasm_path` is URL-only) |
| `graphicsAdapterUrl` | `graphicsAdapterSha256` | `blob:` URL |
| `biosUrl` / `vgaBiosUrl` | `biosSha256` / `vgaBiosSha256` | `{ buffer }` |
| `uefiCodeUrl` / `uefiVarsUrl` | `uefiCodeSha256` / `uefiVarsSha256` | `{ buffer }` (vars writable) |
| `uefiSecureCodeUrl` / `uefiSecureVarsUrl` | `uefiSecureCodeSha256` / `uefiSecureVarsSha256` | `{ buffer }` |
| `tpmPluginUrl` / `tpmWasmUrl` | `tpmPluginSha256` / `tpmWasmSha256` | `blob:` URL |
| ISO (`iso.sha256`) | `iso.verify: true` | `{ buffer }`; size and SHA-256 checked |

Because v64 receives the hashed bytes (directly or through a blob URL), there is
no verify-then-refetch window for those artifacts. `libv86.js` is the exception:
the page executes it before the SDK runs, so the SDK cannot verify the
already-running bundle. A same-origin compromise that can rewrite JavaScript
can therefore also replace the emulator; the integrity pins catch asset-only
tampering, stale caches and partial deploys.

The ISO stays streamed with HTTP Range by default; its manifest digest is
**recorded, not verified**. `iso.verify: true` downloads the whole image,
checks its declared size and SHA-256, and boots the in-memory bytes. That path
holds the ISO in memory for the machine's lifetime and refuses an image over
`iso.verifyMaxMiB` (default 128 MiB; the Alpine virt ISO is 66 MiB). The
`/v64.html` page labels the default ISO digest "recorded, not verified" and
opts in with `?verifyiso=1`.

`stats().integrity` reports the distinction directly:

```ts
{
  verified: ["wasm", "graphicsAdapter", "bios", "vgaBios"],
  recordedOnly: ["iso"],
  unrecorded: [],
  assets: [{ name: "bios", sha256: "73e3…", verified: true, delivery: "buffer", ... }],
  iso: { sha256: null, recordedSha256: "6cd1…", verified: false, delivery: "streamed" },
  verificationMs: 21.4,
}
```

`stats().iso.sha256Verified` is false unless `iso.verify` actually hashed the
bytes. `/meta.json` and the setup script still record the pinned digest; they
are provenance, not a runtime check.

## UEFI (OVMF) firmware

`V64BootSpec.firmware: "uefi"` (or `?uefi=1` on the lab page) replaces
SeaBIOS with OVMF and forces q35 + ACPI; `capabilities.firmware` reports
which firmware is in use. `pnpm setup:v64` verifies the pflash images in
the pinned v64 checkout against their upstream SHA-256, and
`pnpm setup:v64-demo` copies them to `apps/web/public/v64/bios/` (gitignored
like the rest of the demo assets). Missing or modified firmware fails both
steps instead of falling back to SeaBIOS.

Alpine 3.24 boots through OVMF with an IDE disk and reports
`/sys/firmware/efi`; the Playwright gate asserts
`capabilities.firmware === "uefi"`, `EFI_OK` from the guest, and `/dev/sda`.
Windows 11 media needs this boot path in practice.

UEFI loads the ISO before boot instead of streaming it with HTTP Range.
OVMF's ATAPI driver deadlocks on v64's lazily loaded Range-backed CD (the
first 2048-byte read never completes and Bds stays at the TianoCore logo);
the SDK therefore passes `async: false` for the CD only when
`firmware === "uefi"`. SeaBIOS keeps the streaming path. The verified OVMF
code and vars bytes are passed as buffers, so `uefiCodeSha256` /
`uefiVarsSha256` (or the Secure Boot pair) close the firmware TOCTOU too. The
gate takes about 1.5–2.5 min depending on host load (OVMF's Bds plus the
ISO's GRUB loader dominate).

`secureBoot: true` requires `firmware: "uefi"` and q35 and selects
`bios/ovmf-secure-code.fd` + `bios/ovmf-vars-ms.fd` (Microsoft keys). It is
wired but not gated: no signed ESP is committed, so firmware enforcement is
not measured here.

## TPM 2.0

`V64BootSpec.tpm: true` attaches v64's TPM 2.0 behind the CRB interface at
`0xFED40000` and loads the plugin/module (`build/v86-tpm.js`,
`build/libtpms.wasm`). Both are fetched and hashed first and passed as
`blob:` URLs over the verified bytes. It requires `acpi: true`: Linux
binds `tpm_crb` to the ACPI `MSFT0101` device, and the firmware writes its
event log into the TPM2 table. The TPM's permanent state is in memory for the
life of the machine; there is no state image, persistence, or Physical
Presence Interface in this SDK.

`pnpm setup:v64` builds the plugin with the pinned Closure Compiler and copies
`bios/libtpms.wasm`; neither needs a new system package. The LTS ISO needed by
the probe is optional (352 MiB):

```sh
pnpm setup:v64 -- --tpm     # also fetch alpine-standard-3.24.0-x86_64.iso
pnpm setup:v64-demo
pnpm test:v64-tpm           # real boot + TPM probe (SeaBIOS)
pnpm test:v64-tpm-uefi      # the same probe on OVMF (q35)
```

The proof boots Alpine 3.24's **standard/LTS** image because the virt kernel
in the default ISO is built with `# CONFIG_TCG_TPM is not set`. It fails
unless the guest reports all of: `/dev/tpm0` present, driver `tpm_crb`,
`/sys/class/tpm/tpm0/tpm_version_major` = `2`, device HID `MSFT0101`,
`tpm-rng-0` in the hwrng list, a valid `TPM2_GetRandom` response through
`/dev/tpm0`, and a non-empty firmware event log plus a SHA-256 PCR 0.

Measured on 2026-11-29 (BIOS/SeaBIOS, i440FX, 1 CPU, 512 MiB, shared host):

| Probe | Result |
| --- | --- |
| Boot to serial shell | **106.3–228.9 s** over three boots; latest gate **117.4 s** |
| `DRIVER`, `VERSION`, `HID` | `tpm_crb`, `2`, `MSFT0101` |
| hwrng | `tpm-rng-0` |
| `TPM2_GetRandom` (`0x17b`, 16 bytes) | valid 28-byte response through `/dev/tpm0` |
| firmware event log | 992 bytes |
| PCR 0 | 64 hex chars, SHA-256 |

`pnpm test:v64-tpm-uefi` (`V64_TPM_FIRMWARE=uefi`) runs the same probe on
OVMF/q35. It passes: shell in **102.6 s**, same device and GetRandom results,
and a **2837-byte** firmware event log (OVMF measures more). The earlier
OVMF attempt stalled because the firmware's ATAPI driver deadlocked on the
asynchronous Range-backed CD; the UEFI path now loads the ISO synchronously,
which fixed both this boot and the repository's Alpine UEFI gate.

This is a software TPM for guests that require one, not a hardware root of
trust. The page, host and anyone with the memory image can read or change its
state; there is no endorsement certificate, tamper resistance or meaningful
remote attestation.

## Secure Boot

`V64BootSpec.secureBoot: true` uses OVMF's Secure Boot + SMM build
(`bios/ovmf-secure-code.fd`) with Microsoft's enrolled keys
(`bios/ovmf-vars-ms.fd`), both staged from the pinned v64 tree. It requires
`firmware: "uefi"` and q35 (the variable services run in SMM). The firmware
verifies every image it loads; unsigned media is refused.

This option is wired through v64's documented `firmware.secure_boot` contract
and the Microsoft-key variable store, but **no signed-media boot is gated in
this repository**. Alpine's ISO boot loader is not signed, so a Secure Boot
boot of it is expected to be refused. A real gate needs a signed ESP (v64's
upstream test uses a test key and an Authenticode-signed EFI application, and
needs mingw/openssl) or a signed Windows image, neither of which is committed.

## ACPI and CPU count

`V64BootSpec.acpi: true` (or `?acpi=1`) enables v64's ACPI tables; the
disk+ISO boot path works with it (Alpine reaches the login prompt in ~60 s).
One Enter is sent automatically when the ISO stops at ISOLINUX `boot:` or
Windows setup's "Press any key to boot from CD". `cpus` accepts 1–8 and forces
ACPI; with 2 cores the Alpine ISOLINUX path stalls after Enter, so the lab
boots Alpine with one CPU. Windows 11 expects at least 2 cores; the Windows
lab passes `?cpus=2`.

`cpuFeatures: "x86-64-v1" | "x86-64-v2" | "x86-64-v3"` pins v64's CPU feature
preset. Omitted means v64's `x86_64` default, which already has every released
extension (v3-class). Use it to pin the documented Windows 11 baseline
(`x86-64-v2`) or to compare presets; it is wired, not yet gated.

## Machine type and i440fx UEFI

`machineType: "i440fx"` (default) or `"q35"` selects the PC layout. UEFI
defaults to q35. On i440fx, OVMF needs QEMU's PIIX layout and v64 refuses to
start without `qemu_compatible`; `V64Machine` therefore enables it
automatically for i440fx + UEFI, rejects an explicit `false`, and rejects the
flag on q35 where it has no meaning.

That path is real: `/v64.html?uefi=1&machine=i440fx&disk=64&acpi=1` boots
Alpine through OVMF in **130.9 s**, and the guest reports `/sys/firmware/efi`
and `/dev/sda`. It is the configuration `docs/research/nano11-boot.md` used to
get past the q35/OVMF BDS stall. The default gate stays on q35; the i440fx gate
is opt-in:

```sh
WM_V64_I440FX=1 pnpm exec playwright test tests/browser/v64-demo.spec.ts -g i440fx
```

## In-memory disk

`V64BootSpec.disk: { sizeMiB }` attaches an ATA/IDE `hda` backed by a
`SyncBuffer` (an `ArrayBuffer`), with CD-first boot order. The guest sees
`/dev/sda` and writes persist for the session; nothing is saved yet. The demo
page exposes it as `?disk=<MiB>` (1–4096). Capabilities report
`persistence: ["memory-disk"]`.

## Limits (honest)

- **The Alpine lab boots one guest CPU.** `cpus` accepts 1–8 and is passed to
  v64 as `cpu_cores` (more than one forces ACPI and `capabilities.smp`), but
  the 2-CPU Alpine ISO path is not gated here: it stalls after ISOLINUX.
  Windows 11 media expects at least 2.
- **Text-mode VGA only.** The `bochs_vga` adapter draws the Alpine console. No
  X server, Wayland, framebuffer app, GPU, WebGPU or audio. `runtimeResize` is
  false; the canvas can be scaled with CSS but the guest video mode is fixed.
- **No persistence, network, snapshot/restore or PTY.** The ISO is a read-only
  live image and every boot starts fresh. The TPM's state is in memory too.
- **TPM is verified only on BIOS + ACPI + Alpine's LTS kernel.** The default
  Alpine virt kernel has no TPM driver. UEFI + TPM is wired but did not reach
  a serial login in the measured window; Secure Boot is wired but no
  signed-media boot is gated.
- **No TPM 1.2, PPI, state image or attestation.** The CRB is v64's software
  TPM, not a root of trust.
- **`exec` is the serial shell**, with the limits above. It is not a guest
  agent, does not carry binary I/O, and cannot survive a command that consumes
  its own stdin.
- **Keyboard helpers are pass-through only.** `typeText`/`sendScancodes` call
  v64's PS/2 controller. The SDK gate does not prove guest keyboard input; the
  `/v64.html` demo gate additionally proves delivery to the guest's
  `/dev/input/event0` for six mapped keys.
- **No Windows, DOS, 32-bit guest or graphical-desktop test.** The only gate is
  Alpine 3.24 x86_64 long mode, text VGA, serial shell.
- **Not integrated** into `packages/core` or the shared `Machine` contract. The
  separate `/v64.html` lab page uses this package directly.
- **Not a security review.** v64 is a young fork with one visible maintainer;
  one commit and one ISO are pinned. Untrusted images are a large device-model
  attack surface. Artifact hashes catch asset-only tampering, not a
  same-origin attacker who can rewrite the JavaScript that already executes.
- Boot cost is 69–76 s on the shared development host in this run. That is
  full-system emulation, not a Unkernel-style boot. Fetching and hashing the
  small artifacts adds tens of milliseconds locally; opt-in ISO verification
  adds the 66 MiB download and hash.
- Blob URLs are used for URL-only options (wasm and JS plugins). A page with a
  strict CSP must allow `blob:` in `script-src`/`worker-src` and `connect-src`;
  the default lab has no CSP.

## Tests

```sh
pnpm --filter @wirtualize/webmachine-v64 test   # 29 pure unit tests, no VM
pnpm test:v64-sdk                              # real Alpine proof, ~70-90 s
pnpm test:v64-tpm                              # real TPM 2.0 proof, ~2-4 min (needs --tpm assets)
pnpm test:v64-tpm-uefi                         # the same proof on OVMF/q35, ~2 min
pnpm test:v64-demo                             # /v64.html gates, ~6-8 min
WM_V64_VERIFY_ISO=1 pnpm test:v64-demo         # adds the opt-in whole-ISO verify boot
pnpm exec playwright test tests/browser/v64-demo.spec.ts -g "OVMF UEFI" --project=chromium
                                               # OVMF + EFI_OK + /dev/sda, ~1.5-2.5 min
```

`pnpm test:v64-tpm` skips with a clear message when the TPM plugin, module or
LTS ISO is not staged. It writes `results/tpm.json` and `results/tpm-serial.txt`.

Unit tests cover shell quoting, marker generation, command framing, output and
exit-status parsing, chunk/boundary handling, CRLF normalisation, the bounded
replay buffer, capability reporting and spec validation. They do not need a
browser or a VM. The browser proof is the only compatibility claim.

## Licences and provenance

- v64: BSD-2-Clause, copyright the v86/v64 contributors. It is downloaded and
  built from the pinned commit; its source, Wasm and browser bundle are not
  committed.
- SeaBIOS / SeaVGABIOS: LGPLv3, from the v64 `bios/` tree; not committed.
- OVMF / edk2: BSD-2-Clause-Patent, from the v64 `bios/` tree. The Microsoft
  Secure Boot objects in `ovmf-vars-ms.fd` are BSD-2-Clause-Patent. Not
  committed here.
- libtpms 0.10.2 and OpenSSL 3.5.9: compiled into `bios/libtpms.wasm` by
  v64's `tools/libtpms/build.sh`; their licence texts are in v64's
  `bios/LIBTPMS-LICENSES.txt`. Not committed here.
- Alpine Linux 3.24.0 virt and standard x86_64 ISOs: downloaded from the
  official mirror and SHA-256 verified; not redistributed here. Alpine's
  package licences apply.
- The adapter, SDK, harness, server wrapper and tests in this package are
  WebMachine code (MIT).
- See `THIRD_PARTY_NOTICES.md` in the repository root.
