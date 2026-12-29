# Wirtualize WebMachine

<img src="assets/icon.svg" width="56" height="56" alt="">

**The browser is the hardware.**

WebMachine is a browser-native virtualization platform. It runs real operating
systems, their userspace and — over time — desktop applications and games
locally in a web page, with no remote execution, cloud gaming or native helper.

This repository is pre-alpha. The first milestone is real and verified: a
Linux 7.3 kernel and an Alpine 3.24 userspace boot in Chromium in about one
second, entirely on the client, with a terminal, programmatic process control,
a persistent disk that survives reloads, Web Audio, opt-in networking, a real
60 fps guest game on the framebuffer, in-memory suspend/resume, and a shared
folder that persists host and guest files.

![Glimmer Meadow, a real aarch64 game, running on the guest framebuffer in WebMachine](docs/media/glimmer.png)

## Try it

```bash
pnpm install
pnpm setup          # optional: fetch the 4 MB Alpine image (gitignored)
pnpm setup:smp      # optional: fetch the SMP kernel for ?cpus=2
pnpm setup:debian   # optional: fetch the 78 MB Debian image for ?gl=1
pnpm setup:android  # optional: 43 MB Android bionic userspace bundle (test:android-userspace)
pnpm dev            # http://localhost:5173
```

Without the Alpine image the machine boots Unkernel's base shell (busybox and
the `kw` tools). With it, you get Alpine, `apk`, and a persistent root overlay.
URL parameters: `?mem=512`, `?cpus=2`, `?worker=1`, `?jit=0`, `?persist=0`,
`?disk=8` (data-disk GiB), `?distro=none`, `?display=0`, `?sound=0`,
`?webgpu=1`, `?gl=1`, `?gpu=1`.

Several independent machines in one page are an experimental lab:
`/multi.html?machines=2&mem=128&budget=512` (2–4 cards, per-machine guest RAM
reserved against a page budget). It is described below; it does not change the
default single-machine startup.

`?gl=1` gives the guest Mesa a real OpenGL renderer: virglrenderer compiled to
wasm on the page's WebGL2, with frames read back to the guest. It needs a
distro with Mesa packages; the demo prefers the Debian image and installs
`mesa-utils libegl-mesa0 libgles2` in the guest. Presenting a guest GL client's
KMS scanout live in the page canvas needs **both** `?gl=1` and `?gpu=1` and a
WebGL2-capable browser (`gl` alone is readback, `gpu` alone is 2D KMS). Verified
with `eglinfo` (renderer `virgl (...)`, GLES 3.0), a drawn, non-blank 64×64
readback, and the presentation gate; see
[docs/guest-gl.md](docs/guest-gl.md). Separately, a real
Direct3D 9 device and frame pass under Hangover 11.16's wined3d on Mesa
llvmpipe and, in the browser Debian guest, over virgl/WebGL2 — both byte-checked
with the same frame hash; see [docs/d3d9.md](docs/d3d9.md).

`?webgpu=1` presents the guest framebuffer with WebGPU (`writeTexture` from the
guest's native XRGB8888 bytes plus one full-screen draw) when an adapter is
available, and falls back to the 2D canvas on no adapter, an unsupported
canvas or device loss. The default remains 2D; capability is claimed only
after a frame actually reaches the swapchain. See
[docs/webgpu-display.md](docs/webgpu-display.md).

The **diagnostics** button in the top bar opens a local, user-triggered report
of the running page: version/backend/state, capabilities, boot and uptime
timings, console and exec counters, JIT stats, persistence/disk identity, the
saved snapshot format (chunked or legacy), presenter state, shared-folder
backend, trust-store key count, loaded-image signer/integrity, browser
environment facts, and the last classified boot/upload/resume failure. The
drawer can refresh, copy the JSON, or download `webmachine-diagnostics.json`.
Nothing is uploaded or collected in the background; the export can contain your
user agent and file names, but no console buffer, private keys or full
fingerprints. See [STATUS.md](STATUS.md) for the exact limits.

Networking is opt-in and needs a Wisp relay (the browser cannot open raw
sockets):

```bash
pnpm wisp                  # local relay on ws://127.0.0.1:6001
# then open http://localhost:5173/?wisp=ws://127.0.0.1:6001
```

## Programmatic use

The SDK, runtime and CLI are packaged as installable npm tarballs
(`@wirtualize/webmachine`, `@wirtualize/webmachine-runtime`,
`@wirtualize/webmachine-v64`, `@wirtualize/webmachine-cli`), ESM and MIT.
`pnpm pack:check` packs them, installs the tarballs into an empty project
offline, imports both backends and runs the `wm` binary. Hosting headers,
static asset layout, MIME types, caching, CSP and the Node-vs-browser
difference are in [docs/embedding.md](docs/embedding.md).

```ts
import { WebMachine } from "@wirtualize/webmachine";

const machine = await WebMachine.boot({ memoryMiB: 256, persistence: true });
machine.onOutput((text) => process.stdout.write(text));

const { stdout } = await machine.exec("uname", ["-a"]);
console.log(stdout); // Linux ... aarch64 Linux

machine.write("apk add htop\n");
await machine.shutdown();
```

The same SDK runs in Node 24+ and browsers with JSPI (Chrome/Edge 137+,
Firefox 153+, Safari 27+).

`@wirtualize/webmachine-runtime` offers one lifecycle contract over both real
backends:

```ts
import { bootMachine } from "@wirtualize/webmachine-runtime";

const machine = await bootMachine({ backend: "unkernel", spec: { memoryMiB: 256 } });
// or, in a browser with the v64 assets staged: { backend: "v64", spec: { iso: "cached" } }
const { stdout } = await machine.exec("uname", ["-m"]);
await machine.stop();
```

An experimental full-system x86-64 backend lives in
`packages/v64` (`@wirtualize/webmachine-v64`). It boots a real Alpine x86_64
live ISO through v64 and exposes lifecycle, serial console/`exec`, stats and VGA
canvas access. It takes 1–8 CPUs, BIOS or OVMF UEFI, a TPM 2.0 device, text-mode
VGA, an optional memory/IndexedDB disk and an opt-in e1000 NIC over a Wisp
relay; it has no audio or snapshots and is not yet integrated into
`packages/core` (the runtime package adapts it):

```sh
pnpm setup:v64 -- --no-iso   # reuse the verified spike cache
pnpm build
pnpm test:v64-sdk            # real Alpine boot + SDK proof, ~70-90 s
```

A `wm` CLI drives the same runtime from a terminal:

```bash
pnpm build
pnpm exec wm info
pnpm exec wm doctor             # runtime + optional browser assets
pnpm exec wm boot -- uname -a
pnpm exec wm boot --mem 512 --distro ./alpine.erofs   # interactive shell
pnpm exec wm image create --name dev --distro ./alpine.erofs --out dev.wmi
pnpm exec wm image pack dev.wmi --out dev.wmi
pnpm exec wm image inspect dev.wmi
pnpm exec wm boot --image dev.wmi -- uname -m
```

Portable `.wmi` machine definitions are documented in [docs/wmi.md](docs/wmi.md).

## How it works

The first execution backend is [Unkernel](https://github.com/pithings/unkernel):
Linux compiled to WebAssembly with a real MMU, scheduler, ext4, TCP/IP and 9p,
plus an aarch64 user-mode emulator and JIT for unmodified distribution
binaries. The kernel is compiled code, not emulated; only guest userspace is
translated. WebMachine adds lifecycle, console, persistence and a stable SDK
around it, and will add further backends (full-system x86, WebGPU devices)
behind the same contract.

| Layer | Today | Next |
| --- | --- | --- |
| CPU | wasm kernel + aarch64 JIT | x86-64 via v64 (SDK MVP) / direct translation |
| Memory | wasm linear memory + SAB | snapshots, shared arenas |
| Storage | IndexedDB data disks, OPFS/IndexedDB shared folder, `.wmi` images | OPFS-backed images |
| Display | ANSI terminal + `/dev/fb0` canvas; optional WebGPU presenter | virgl/guest 3D, headed GPU validation |
| Network | opt-in Wisp relay (e1000 on v64); no inbound/UDP/IPv6 | WebTransport |
| Runtime | TypeScript SDK, runtime package and `wm` CLI | Rust/WASM devices |

### x86-64 experimental backend

`packages/v64` boots a real Alpine x86_64 full-system PC through the pinned
[v64](https://github.com/speedyHKjournalist/v64) emulator and exposes
lifecycle, serial console, `exec`, stats and VGA frames:

```bash
pnpm setup:v64          # build v64 at the pinned commit + verified ISO
pnpm test:v64-sdk       # boot, uname -m, X86-42, exit codes, canvas proof
```

Measured here: 63–77 s boot, 1024×768 VGA text output, `exec` 0.1–0.9 s. The
default gated Linux lab boots one CPU in text mode with no NIC or snapshots;
the SDK also takes 1–8 CPUs, OVMF UEFI, a TPM 2.0 device, an optional disk and
an opt-in e1000 NIC over a Wisp relay (gated separately by
`pnpm test:v64-network`).
This is not a Windows gaming claim: the SDK installs Windows 10 LTSC on a
40 GiB persistent disk, binds an e1000 through a Wisp relay, and reaches a
local-account Explorer desktop. The tiny10 image is stripped (Start/search do
not open), and no activation or Windows Update completion is claimed. See
`packages/v64/README.md`, `experiments/windows/oobe/` and ADR-0002.

A second, non-Alpine x86 image is gated at the installer screen: the optional
`pnpm test:v64-debian` boots the official Debian 13.8.0 (trixie) netinst ISO,
edits the ISOLINUX entry with `Tab` to add `console=ttyS0,115200n8`, and proves
the guest's own debconf language screen over serial in **76.6–78.9 s**
(SeaBIOS, i440fx, 1 CPU, 1024 MiB, 1 460 Range responses, 0 whole-file
fetches). It is installer-screen compatibility only — nothing is partitioned,
downloaded or installed. Evidence: `packages/v64/results/debian.json`,
`debian-serial.txt`, `debian-boot-menu.png`; ISO pinned by SHA-256 in
`scripts/fetch-v64-debian.mjs`.

```bash
pnpm setup:v64-debian   # fetch + verify Debian 13.8.0 netinst (~795 MB)
pnpm test:v64-debian    # installer language screen; skips without the ISO
```

The browser lab at `/v64.html` (after staging assets) boots the same machine
with a serial command form and PS/2 keyboard forwarding:

![WebMachine x86-64 lab running Alpine through v64](apps/web/v64-results/demo-page.png)

#### Browser lab: `/v64.html`

The SDK has a separate browser page, `/v64.html`, with a live VGA canvas, the
serial console/log, a serial command form, PS/2 keyboard forwarding, boot
options (SeaBIOS or OVMF UEFI, q35 or i440fx, disk size and storage) and a
restart button. It is a lab page alongside the aarch64 demo, not a replacement
for it.

```bash
pnpm setup:v64          # once: pinned v64 build, BIOS and verified ISO
pnpm setup:v64-demo     # stage them in apps/web/public/v64 (gitignored)
pnpm dev                # open http://localhost:5173/v64.html
pnpm test:v64-demo      # deterministic Playwright proof (boot, exec, canvas, Range,
                        # keyboard, UEFI, and opt-in network/i440fx/ISO-verify cases)
WM_V64_I440FX=1 pnpm exec playwright test tests/browser/v64-demo.spec.ts -g i440fx
                        # opt-in OVMF-on-i440fx gate (~2-5 min)
```

Adding `?uefi=1` selects OVMF (q35 + ACPI by default); `?machine=i440fx`
selects the i440fx layout, where the SDK enables v64's required
`qemu_compatible` mode. TPM 2.0 and Secure Boot are SDK options with their own
gates (`pnpm test:v64-tpm`, `pnpm test:v64-tpm-uefi`); the lab page does not
expose them.

`pnpm setup:v64-demo` hard-links or copies the pinned `libv86.js`,
`v86.wasm`, `v86-bochs-vga.js`, SeaBIOS/VGA BIOS and
`alpine-virt-3.24.0-x86_64.iso` from `experiments/v64/.cache/` and writes
`apps/web/public/v64/manifest.json`. Nothing there is committed. If the cache is
missing, both the setup script and the page report that `pnpm setup:v64` must
run first.

The gate boots the same Alpine live ISO at 512 MiB with one CPU and a 1024×768
text VGA canvas. Latest run (`apps/web/v64-results/demo.json`, Chromium
159.0.8154.6, shared development host):

| Metric | Result |
| --- | ---: |
| SDK boot (emulator start → serial shell) | 64.1 s |
| Page start → `window.machine.state === "running"` | 64.5 s |
| v64 load (construct → `emulator-loaded`) | 0.10 s |
| Login prompt → shell prompt | 0.42 s |
| `exec("uname", ["-m"])` | 0.37 s, `x86_64`, exit 0 |
| `exec("sh", ["-c", "echo X86-$((6*7))"])` | 0.13 s, `X86-42` |
| Serial form command `echo UI-$((6*7))` | 0.12 s, `UI-42` |
| VGA canvas | 1024×768, 29 199 lit pixels, 4 colours |
| ISO serving | 656 HTTP `206`, 0 whole-file `200` responses, 51.6 MiB |
| Keyboard forwarding | `/dev/input/event0`: A, 1, Enter, Backspace, Left, Esc all delivered |

Boot was 64.1 s in the latest committed gate (2026-11-29 20:16Z, refreshed at
`10c309c`) and 70.7–90.8 s in earlier passing gates on the same shared host;
treat the number as host- and load-dependent.

`pnpm test:v64-demo` covers the manifest-missing error, a corrupted-SeaBIOS
refusal, the main boot gate above, and the opt-in network, disk/ACPI, UEFI,
i440fx-UEFI and `?verifyiso=1` cases.

Vite's dev server (sirv) serves the ISO with HTTP Range in this setup; the test
asserts at least one `206` and no `200` body response. Production hosts must
preserve Range support for the CD-ROM path. The page's keyboard map is physical
PS/2 set-1 for the emulated US layout, not a character translator; the gate
proves the guest kernel receives the six mapped keys, not that a VGA text
console can be read back without OCR.

Honest limits of this page: one guest CPU (the SDK takes 1–8), 512 MiB, fixed
text-mode VGA, a read-only live ISO, an optional memory/IndexedDB disk, and no
audio, snapshot, PTY or GUI; its default network is off, with an opt-in e1000 +
Wisp path (`?net=wisp&wisp=<relay>`). It is **not** a desktop and does not claim
Windows, DOS, 32-bit guests, GPU or gaming support; the measured Windows lab
lives in `/windows.html`. Boot is tens of seconds
because it is full-system emulation, not a Unkernel-style boot.

#### Multi-machine lab: `/multi.html`

The multi-machine lab runs several independent Unkernel machines at once in one
page and proves they do not interfere:

![WebMachine multi-machine lab: two independent machines, isolation check passed](docs/media/multi-machine.png)

Each card has its own xterm, state pill, memory/CPU line, backend label and
start/stop/restart controls, and boots through
`bootMachine()` from `@wirtualize/webmachine-runtime`. "run in all" sends a
distinct marker (`A-42`, `B-42`, …) to every running machine and passes only
when each returns its own marker and none of the others'.

```bash
pnpm dev                # open http://localhost:5173/multi.html
pnpm test:multi         # Playwright: 2 machines, isolation, stop/restart, budget
```

URL parameters: `?machines=2..4` (default 2), `?mem=` per-machine guest RAM in
MiB (clamped to 64–1024, default 128), `?budget=` total guest RAM in MiB
(default 512), `?distro=base|alpine` (Alpine only when the image is staged with
`pnpm setup`), `?autostart=0` to leave the cards idle.

Guest memory is reserved **before** a boot starts. A card whose RAM would push
the page past the budget is refused with an explicit message and never boots;
stopping a machine releases only its own reservation, after which a refused
card can start. With `?machines=3&mem=256&budget=512`, machines A and B run
(512 MiB) and C is refused.

Honest limits: these are separate machines, not one machine split across cards
— there is **no scheduling, migration or cross-machine snapshot**. Each card is
Unkernel with `worker: false`, no persistent disk and no network here. The
unified runtime contract has no guest resize, so terminals keep the guest's
boot geometry. v64 is offered as a page backend only when the `/v64` assets are
staged; without them the control is hidden with a note. The base shell is
enough for the gate; the optional Alpine case skips when the image is absent.

### Android aarch64 userspace binaries (experimental)

Unmodified **Android aarch64 command-line binaries built against bionic** run in
the same Unkernel Linux guest when their loader and libraries are staged. This
is not an Android OS: the default Unkernel kernel is not Android-enabled, but a
custom wasm kernel with **binder/binderfs, SELinux, ext4/FUSE/overlayfs and
dm-verity** has been built and probed ([`docs/research/android-wasm-kernel.md`](docs/research/android-wasm-kernel.md)).
There is still no Android init/property service, zygote/ART, SurfaceFlinger,
APK installer or Android GPU/audio stack.

The optional gate stages the official Termux bootstrap plus Termux's
`aosp-libs` (Android 9 bionic `linker64`/`libc`) and `aosp-utils` (AOSP
`toybox`, `mksh`) into a gitignored cache, mounts the prefix at the hard-coded
Termux path `/data/data/com.termux/files/usr` and the bionic system tree at
`/system`, then runs real binaries:

```bash
pnpm setup:android            # ~43 MB, pinned URLs and SHA-256, not committed
pnpm test:android-userspace   # boot + mount + exec; SKIPs without the bundle
```

Measured 2026-11-30 on `Linux 7.3.4+ … aarch64` (256 MiB, base shell):
Termux `bash` prints `ANDROID-42` and returns exit 7 when asked; Termux
`coreutils` 9.12 and `dpkg` run; AOSP `toybox` prints `TOYBOX-42` and
`mksh` prints `MKSH-44`; stdout, stderr, pipelines, `sleep`, signals and the
guest `dmesg` work. Whole gate: **2.1–2.8 s** (boot 136–251 ms; two runs).
Android services fail
as expected: `setprop` has no property service, and `am` has no
`/system/bin/app_process`. Details, ELF/loader evidence and the exact boundary
are in [docs/research/android-arm64.md](docs/research/android-arm64.md).

### Verified compatibility snapshot

| Capability | State |
| --- | --- |
| aarch64 Linux (Alpine, base shell) | working; terminal, files, persistence, snapshots, Wisp networking, SMP, audio |
| Android aarch64 userspace (bionic) | experimental userspace-only: Termux `bash`/`coreutils`/`dpkg` and AOSP `toybox`/`mksh` run via their bionic `linker64`; a custom wasm kernel with binderfs/SELinux/ext4/dm-verity is built and probed (`docs/research/android-wasm-kernel.md`); no Android init/property service, zygote/ART, APK or GUI |
| Framebuffer guest game | working (`glimmer`, 60 fps) |
| WebGPU frame presentation | working, byte-exact; SwiftShader here, hardware Intel UHD 620 measured on `shard` |
| Guest OpenGL | opt-in `gl: true`; virgl→WebGL2, GLES 3.0 readback; page presentation of a KMS GL client needs both `gl: true` and `gpu: true` plus WebGL2 |
| x86-64 full-system | v64 SDK: 1–8 CPUs, SeaBIOS/OVMF, TPM option, optional disk, opt-in Wisp NIC; Alpine and Debian installer gated |
| x86-64 guest networking | opt-in `network: "wisp"`: e1000, DHCP `192.168.86.100`, public TCP egress through a Wisp relay; no inbound/UDP/IPv6 |
| Windows 10 LTSC 2021 (x64) | installs from rebuilt media on a 40 GiB IndexedDB disk (2 h 06 min apply, 5.1 GB store), binds an Intel e1000 through Wisp (DHCP + HTTP) and reaches a local-account **Explorer desktop** (2 vCPUs with `smpJit`); tiny10 is stripped (no Start/search), no activation or update completion |
| Several machines at once | experimental `/multi.html`: 2–4 separate Unkernel machines, per-page guest-memory budget, isolation check; no scheduling or migration |
| Wine (aarch64) | measured: `ARM-42` in ~0.51 s; 64-bit-only prefixes |
| Wine x86-64 | Hangover 11.16 ARM64EC/FEX: `X64-42` in **66 ms** median (Box64 fallback: 42 s); console fixtures only |
| Wine 32-bit | Hangover WoW64/Box64: `X86-32` in **683 ms** median, real 32-bit PuTTY and the 7-Zip installer/GUI open their windows; 32-bit FEX crashed in 11.16 |
| Direct3D 9 | byte-checked clear+triangle frame on x86-64/llvmpipe, x86-64 over guest virgl, 32-bit i386/Box64, and 32-bit over guest virgl (same hash `7a1f26c5`) |
| Steam / DXVK / 3D games | experimental Wine/ARM64EC only; 64-bit GUI apps can crash; Vulkan 1.3 and assets are blockers |

The Windows 10 install recipe (readable media, EnterpriseS key, persistent disk,
e1000 driver CD, local account/OOBE) is in
[`docs/windows-install.md`](docs/windows-install.md); evidence is under
`experiments/windows/`. `/windows.html` exposes the boot-order, disk, network
and Wisp controls.

Read the [architecture page](docs/architecture.html),
[ARCHITECTURE.md](ARCHITECTURE.md), [ROADMAP.md](ROADMAP.md) and
[STATUS.md](STATUS.md). Current measurements are in `bench/results/`.

## Architecture

[docs/architecture.html](docs/architecture.html) is a self-contained system
map — both execution backends and the runtime contract, the browser app and
the `wm` CLI, `.wmi` images and author trust, IndexedDB storage and snapshots,
and the capability boundary. It cites committed evidence and marks
experimental or wired-only paths; [ARCHITECTURE.md](ARCHITECTURE.md) remains
the prose source of truth. Open the file directly in a browser
(`xdg-open docs/architecture.html`); it needs no build, server or network and
works from `file://`.

### Demo recording

[![WebMachine demo: base shell boot, real commands, suspend and resume](docs/demo/webmachine-demo.png)](docs/demo/webmachine-demo.webm)

[39.9 s recording (WebM, 1.2 MB)](docs/demo/webmachine-demo.webm): the bundled
base shell boots, runs real commands, and survives a suspend/resume — no
Alpine or v64 assets. Reproduce it with:

```bash
pnpm install
pnpm exec playwright install chromium   # once
pnpm demo:record                        # needs ffmpeg/ffprobe; port 5199
```

The recorder types into the page and asserts each command's guest output;
details and limits are in [docs/demo/README.md](docs/demo/README.md).

## Verification

```bash
pnpm test           # SDK integration: boot, exec, console, frameView (Node)
pnpm pack:check     # npm tarball report + clean-room offline install proof
pnpm check:syntax   # parse-check scripts, benchmarks and experiments
pnpm test:browser   # Playwright: Chromium boot, Alpine, persistence, display
pnpm test:firefox   # Playwright: Firefox boot, diagnostics, multi, shared folder
pnpm test:webkit    # Playwright: WebKit/WPE, same cross-browser checks
pnpm test:cross-browser  # Firefox + WebKit: boot, diagnostics, multi, shared folder
                         # (32 tests, ~1.3 min; 4 skips need the Alpine image)
pnpm test:webgpu    # Playwright: WebGPU presenter, readback, fallback (SwiftShader)
pnpm test:gl        # optional: Debian guest GL on virglrenderer, ~1.3 min
pnpm test:android-userspace  # optional: Android aarch64 bionic userspace binaries
pnpm test:v64-sdk   # experimental x86-64 backend proof (Alpine, serial exec, VGA)
pnpm test:v64-demo  # /v64.html browser lab: boot, exec, canvas, Range, keyboard
pnpm test:v64-network  # opt-in e1000 + Wisp: DHCP, route, DNS, HTTP from the guest
pnpm test:v64-debian  # optional: Debian 13 installer language screen (needs the ISO)
pnpm test:v64-tpm   # optional: TPM 2.0 proof on SeaBIOS (needs --tpm assets)
pnpm test:multi     # /multi.html: two machines, isolation, stop/restart, budget
pnpm bench          # fresh-page boot and CPU benchmark
pnpm bench:smp      # parallel speedup on one vs two guest CPUs
pnpm bench:display  # 600 frames of glimmer: 2D vs WebGPU, verified pixels
pnpm probe:webgpu   # adapter, canvas, OffscreenCanvas and readback capabilities
```

The WebGPU tests and benchmark launch Chromium with
`--enable-unsafe-webgpu --use-angle=swiftshader --enable-unsafe-swiftshader
--use-vulkan=swiftshader --enable-features=Vulkan`. On this Linux host that
yields a software SwiftShader adapter; the numbers are CPU and software
rasterisation, not GPU throughput. Pixels are verified with
`copyTextureToBuffer` of an offscreen texture, never with a page screenshot:
headless Chromium composites a WebGPU page canvas blank even when rendering
works.

## Provenance and licenses

Original WebMachine code is MIT. Unkernel's SDK is MIT; its kernel bundle is
GPL-2.0 (Linux + BusyBox). Alpine is redistributed only as a downloaded,
checksum-verified image, not part of this repository. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

WebMachine is an independent project. It is not affiliated with or endorsed by
the Unkernel, v86, Aero, FEX, Wine or Valve projects.
