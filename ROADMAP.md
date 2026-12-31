# Roadmap

Directional milestones, revised when evidence justifies it. Every claim of
completion requires a test or measurement committed to the repository.

## Phase 0 — Foundation and reconnaissance — **complete**

- [x] Repository, pnpm workspace, TypeScript/Rust-ready toolchain.
- [x] Inspect and test Unkernel; decide integration model (ADR-0001).
- [x] `AGENTS.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `STATUS.md`.
- [x] Reproducible build, typecheck, Node and browser tests.
- [x] Benchmark harness with committed results.

## Phase 1 — First working WebMachine — **in progress**

Acceptance: a real Linux environment boots locally in a browser, is
interactive, persistent and programmable.

- [x] Boot Linux 7.3 (wasm) in Chromium.
- [x] Boot Alpine 3.24 userspace; run unmodified aarch64 binaries.
- [x] Interactive ANSI terminal with resize and input.
- [x] Programmatic `exec` / `spawn`, console replay, lifecycle events.
- [x] Persistent disk surviving reload (IndexedDB).
- [x] Minimal SDK (`@wirtualize/webmachine`) and browser demo.
- [x] Playwright integration tests (boot, Alpine, terminal, persistence).
- [x] Startup, memory and CPU benchmarks with JIT comparison.
- [x] Framebuffer demo (`/dev/fb0`), keyboard/mouse forwarding, and a real
  graphical guest program (`glimmer`, 60 fps).
- [x] Web Audio output for guest ALSA/PCM streams.
- [x] Networking in the demo (Wisp), explicit opt-in, verified end-to-end.
- [x] Snapshot/restore API with measured sizes/times (same session).
- [x] UI suspend/resume for in-memory machines, verified with a guest file.
- [x] Durable suspend: encoded snapshot (~16 MB for 128 MiB) in IndexedDB,
  resumed after a page reload; stored compressed (gzip container, ~2.9 MB for
  a 64 MiB guest, ~3.9 MB for the 128 MiB Alpine guest) with raw snapshots
  still accepted (ADR-0009).
- [x] Host↔guest shared folder over 9p (upload/list/download, both directions).
- [x] Durable shared-folder trees: OPFS first with IndexedDB fallback, nested
  paths, directory upload (picker and drag/drop), breadcrumb navigation,
  create-folder, download, and in-place migration of the old root-only
  IndexedDB store (ADR-0010).
- [ ] Shared-folder mounts in worker/SMP mode (Unkernel mounts the `Fs` where
  the 9p server runs; the SDK has no transfer/proxy for a host `Fs` into a
  worker, so the demo hides the panel there).
- [x] Snapshot with persistent-disk identity: the SDK holds the inline
  `CowDisk`, resumes it in session, reopens the same IndexedDB identity and
  generation after a reload, and surfaces Unkernel's mismatch error.
- [x] Chunked durable snapshots: the unchanged gzip container is stored as a
  manifest plus 4 MiB records with per-chunk SHA-256; a missing/corrupt chunk
  is refused by index and legacy whole records still restore (ADR-0009).
- [x] Streaming snapshots: suspend and resume run through bounded chunks and a
  crash-safe store, so the SDK and storage share of peak memory no longer grows
  with the guest (ADR-0015).
- [x] Worker/SMP and inline custom-kernel persistent-disk snapshots: worker
  builds the disk from its spec and Unkernel checks the same store on restore;
  inline custom kernels load their module once to open the disk in the SDK; the
  demo saves worker/cpus/kernelUrl for resume (2026-12-31, ADR-0003 addendum;
  browser gate added to `tests/browser/snapshot-streaming.spec.ts`).
- [ ] Remove the backend's own guest image from suspend/resume (needs Unkernel to
  lend the held memory on commit and to fill new memory through a loader on
  restore, and to clear `Kernel.opts.restore`/the worker boot spec after
  `loadSnapshot()`; exact change in ADR-0015).
- [x] Package the SDK and CLI as installable npm tarballs; document embedding
  and hosting headers (`docs/embedding.md`, `pnpm pack:check`).
- [x] SMP machine with 2 CPUs (SMP kernel bundle + workers); measured
  1.35× parallel speedup on two shell loops.
- [x] Firefox 159 passes the boot gate, diagnostics, multi-machine and
  shared-folder specs (`pnpm test:firefox`: 14 passed, 2 Alpine skips).
- [x] WebKit 27.2 (WPE/WebKitGTK, the closest engine to Safari on Linux)
  passes the same four page specs (`pnpm test:webkit`: 14 passed, 2 Alpine
  skips). Safari itself remains unavailable on a Linux host.
- [x] Publish an architecture page (`docs/architecture.html`) with the two
  backends, runtime contract, `.wmi` trust path, storage and capability
  boundary, citing committed evidence and labelling wired-only paths.
- [ ] Publish a two-minute demo recording. A gated 40 s recording is committed
  at `docs/demo/webmachine-demo.webm` and reproducible with `pnpm demo:record`
  (boot, commands, file I/O, suspend/resume); a longer walkthrough waits on
  recordable UI flows.

Next immediate work: a longer demo recording, and the remaining Windows/v64
follow-ups (Windows 11 desktop visibility and stability, non-stripped media,
v64 snapshot/restore, v64 patch 0001).

## Phase 2 — Runtime infrastructure

- [x] Unified lifecycle over two real backends
  (`@wirtualize/webmachine-runtime`), preserving backend-specific capabilities.
- [ ] Device abstraction informed by a second backend's devices (not yet needed).
- [x] Two independent worker-backed machines in one page (API-level test).
- [x] Multiple-machine UI and isolation at the API/page level: `/multi.html`
  runs 2–4 separate Unkernel machines in one page, each with its own xterm,
  lifecycle and guest-memory reservation; a boot that would exceed the page
  budget (512 MiB default) is refused with an explicit message, and `run in
  all` proves each machine returns only its own marker (`pnpm test:multi`).
  Still separate machines: no scheduling, time-sharing, migration or
  cross-machine snapshot.
- [ ] Scheduling, migration and resource accounting beyond the per-page memory
  budget.
- [x] `.wmi/1` machine definitions: schema, path validation, layer sizes and
  checksums, `wm image create|inspect`, `wm boot --image` (manifest + sidecar
  layers).
- [x] Single-file `.wmi` container: deterministic gzip+ustar, `wm image
  pack|inspect|unpack`, verified layer hashes, and boot from a container with
  temporary extraction.
- [x] Browser-side single-file `.wmi` loading (gzip/tar validation, WebCrypto
  layer checks, in-memory read-only distro device).
- [x] Ed25519 image signatures: CLI sign/verify plus browser-loader
  verification of the embedded signature.
- [x] A user trust store for signing keys: `wm key trust|untrust|list`,
  `image verify --trusted`, and `--require-trusted` on `unpack`/`boot`.
- [x] Browser-side author trust: a per-origin IndexedDB trust store, signer
  badge/panel and `?requireTrusted=1` against the same Ed25519 keys (F6).
- [x] Trust bundles: export and reviewed import between the CLI keyring and the
  browser store, with monotonic distrust (ADR-0017).
- [ ] A self-contained kernel layer in the browser (the loader still needs the
  SDK/kernel asset next to the image).
- Snapshots, restore and migration between tabs/devices.
- Observability: structured logs, counters, profile export, error taxonomy.
- SDK stability: semver, API docs, typed events, cancellation everywhere.

## Phase 3 — Hardware acceleration

- [x] WebGPU capability, presentation-cost and guest-graphics research
  (`docs/research/webgpu.md`): the original host had no hardware adapter; the
  presenter was later measured on SwiftShader and on hardware (Intel UHD 620,
  RX 9070 XT).
- [x] `frameView()` + `WebGpuPresenter` with 2D fallback, byte-exact readback
  test and 600-frame benchmark; deterministic SwiftShader CI path
  (`docs/webgpu-display.md`; median 0.81 ms/frame vs 1.19 ms allocating 2D at
  640×480, `maxChannelDiff` 0, software adapter).
- [ ] `/dev/fb0` path for 2D and a WebGPU compositor (covered by the above).
- [x] 1280×720 presentation and damage tracking (2026-12-04): both display
  paths are byte-exact at 640×480, 1280×720 and 1920×1080; the 2D damage path
  writes 0.4–1.6% of pixels and is 1.7–2.4× faster than forced-full
  (`bench/results/2026-12-04T07-58-18Z-display-webgpu.json`,
  `docs/webgpu-display.md`).
- [ ] Headed GPU compositor test: headless tests verify offscreen readback, not
  compositor pixels (`docs/webgpu-display.md`).
- [x] virgl/WebGL2 path for OpenGL guests (`gl: true`, `?gl=1`): real Debian
  13.7 + Mesa 25.0.7 guest, `eglinfo` renderer `virgl (...)`, GLES 3.0, and a
  64×64 draw read back non-blank; functional only (readback, not page
  presentation, no throughput claim). `pnpm test:gl`; see `docs/guest-gl.md`.
- [x] virtio-gpu/KMS scanout (`gpu`) and presentation of a GL client's frames
  in the page (2026-12-29, ADR-0016): `machine.gpu`/`ScanoutPresenter` need
  both `gl` and `gpu` plus WebGL2, with bounded guest sizes and context
  loss/release; `tests/browser/guest-gl.spec.ts`, `tests/bench/guest-gl.mjs`,
  `bench/results/2026-12-29T18-31-44-611Z-guest-gl.json`. Presentation variants
  were measured on SwiftShader only (`bitmap-2d` 0.03/0.035 ms at
  640×480/1280×720); hardware guest-GL throughput is not claimed.
- [ ] Guest-GL performance versus software on hardware, and the worker-mode
  virtio-gpu command guard.
- Evaluate Vulkan→WebGPU (wgpu/Naga, vkd3d-proton) with real workloads.
- Zero-copy frame transport via SharedArrayBuffer; shader/pipeline caches.
- Benchmarks: frame time, command submission, shader compile, readback.

## Phase 4 — Binary compatibility

Research complete; decision in ADR-0002.

- [x] Stage 1a: v64 boot spike (pinned release build, Alpine x86_64, serial
  proof, VGA canvas, 52 s boot, 1.84 s 20k loop); `pnpm test:v64`.
- [ ] Stage 1b: v64 SDK backend MVP (`backend: "v64"`, serial `exec`, canvas
  input, stats, snapshot/disk tests, declared boot budget).
  - [x] Browser lab page `/v64.html`: pinned bundle loading, 512 MiB/one-CPU
    Alpine boot, VGA canvas, serial log and command form, PS/2 keyboard
    forwarding, honest limits and a deterministic Playwright gate
    (`pnpm test:v64-demo`, `apps/web/v64-results/`). The SDK is still not
    behind the shared `Machine` contract.
  - [x] OVMF UEFI (`?uefi=1`) gated with `/sys/firmware/efi` and `/dev/sda`;
    i440fx + `qemu_compatible` UEFI boots and has an opt-in gate; TPM 2.0
    gated on SeaBIOS and on OVMF; Secure Boot wired, not gated.
  - [x] Writable disk (`?disk=<MiB>`, memory or sparse IndexedDB), ACPI and
    1–8 CPUs.
  - [x] Second non-Alpine x86 image: Debian 13 (trixie) netinst reaches its
    installer language screen over serial (SeaBIOS/i440fx, 1 CPU, 1024 MiB,
    76.6–78.9 s) via `pnpm setup:v64-debian` + `pnpm test:v64-debian`;
    installer-screen compatibility only, no installation.
  - [x] Declared boot budget: `V64_BOOT_BUDGET_MS` (180 s) is asserted by the
    SDK proof and documented in `packages/v64/README.md`.
  - [x] Committed, verified v64 patch set applied by `pnpm setup:v64`, with the
    non-legacy HPET that Windows 11 24H2/25H2 needs (ADR-0014).
  - [ ] Upstream or replace v64 patch 0001 (QEMU-style legacy route with a MADT
    override); re-run Windows 11 25H2 on the default patched build. 25H2
    reached first logon on 2026-12-29 using lab patches and `--no-hpet`
    (`experiments/windows/nano11/results/2026-12-29-25h2-oobe-to-signin.json`);
    the default build without diagnostics has not booted Windows.
  - [x] Snapshot/restore for the v64 SDK: `V64Machine.snapshot()`/
    `snapshotBytes()` and `V64Machine.restore()`/`restoreBytes()` use v64's
    `save_state()`/`restore_state()` with artifact/ISO/config checks and a
    persisted IdbDisk/OpfsDisk identity/generation reference (ADR-0018).
    Refused: Wisp networking, read-only media disks, >2048 MiB RAM (needs
    v64's streaming API); no compression/chunking or browser gate yet.
- [ ] Stage 2: legacy 32-bit Windows/DOS images with documented recipes.
- [ ] box64 inside Unkernel for x86-64 Linux user binaries, measured against
  the v64 path before investing further.
- [x] Differential instruction tests against a real x86-64 CPU: 64-bit
  user-mode integer, SSE–SSE4.2, AVX/AVX2, FMA, MMX and x87 (`tests/x86-diff`).
- [ ] Extend them to compatibility and 32-bit modes, system instructions, and
  multi-core atomics and memory ordering; adopt the proposed v64 fixes into
  `patches/v64/` (0003-x87 only after 32-bit coverage).
- [ ] AOT translation and persistent compilation caches; profile hot paths.
- [x] Comparative evaluation of v64, v86_64, v86, Aero, QEMU-wasm (measured;
  see `docs/research/x86-strategy.md`).
- Do not build a monolithic x86 backend or a new JIT; partition adapters and
  validate each stage independently.

## Phase 5 — Windows and gaming

Research complete: `docs/research/wine.md` (Wine is not an emulator, Proton
needs Vulkan 1.3, v64's Windows path is a real Windows guest, Steam is a
separate proprietary/anti-cheat gate).

- [x] Wine smoke gate in the Unkernel Debian guest (measured 2026-11-28):
  native aarch64 `wine` 10.0~repack-6 printed `ARM-42` 5/5 (median 506 ms;
  prefix 27.2 s, 543 MiB); `wine64:amd64` 10.0 under `box64` 0.3.4 printed
  `X64-42` 5/5 (first 6.7 s, median 42.3 s, 83.7× native; prefix 154.5 s,
  772 MiB). Packages and the x64 prefix survived a reboot on the data disk;
  `X64-42` still ran in 39.0 s. Evidence:
  `experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json`.
- [x] FEX/Hangover comparison (2026-11-28): with an 8 GiB disk, Hangover 11.16
  ARM64EC/FEX runs native `ARM-42` in 36 ms median and x86-64 `X64-42` in
  **66 ms** median (1.8× native), ~641× faster startup than Box64's 42.3 s.
  Install 338 s, prefix 95 s, disk 2.7 GiB used; 3 KiB console fixtures only.
  ADR-0005 adopts Hangover/ARM64EC as the preferred x86-64 Wine path, with
  Box64 retained as fallback. Evidence:
  `experiments/fex/results/2026-11-28T15-00-06Z-fex-hangover.json`.
- [x] 32-bit Windows gate (2026-11-28): a real i386 PE (`PE machine
  0x014c`) prints `X86-32` 5/5 under Hangover 11.16 through
  `HODLL=wowbox64.dll`, median **683 ms** (18.5× native; earlier run 634 ms;
  x86-64 `X64-42` 64 ms, native `ARM-42` 37 ms) on the 8 GiB disk. The
  documented `HODLL=libwow64fex.dll` **does select FEX** — the DLL loads and
  prints `starting FEX` — but the 32-bit FEX runtime crashes `c0000005` before
  the fixture. No GUI/D3D/installer tested. Evidence:
  `experiments/wine32/results/2026-11-28T18-28-03Z-wine32.json`; method and
  blocker in `experiments/wine32/README.md`.
- [x] 32-bit D3D9 over browser virgl (2026-11-28): the i386 probe under
  Hangover/Box64 renders through guest `virpipe` to virglrenderer on WebGL2 and
  prints `fnv1a32=7a1f26c5` (`pnpm test:wine32-virgl`).
- [x] 32-bit Direct3D 9 (2026-11-28): the i386 D3D9 probe passes 3/3 under
  Hangover WoW64/Box64 with Xvfb/llvmpipe — HAL device, `Present`, inside
  `191,32,32`, outside `0,0,64`, `fnv1a32=7a1f26c5`. `pnpm test:wine32-d3d9`;
  `experiments/wine32-d3d9/results/2026-11-28T18-48-43Z-wine32-d3d9.json`.
- [x] Real Windows applications (2026-11-28): official 32-bit PuTTY runs
  under Hangover WoW64/`wowbox64.dll` in headless Xvfb and creates a
  `"PuTTY Configuration"` 450x410 window; the 7-Zip 24.08 installer completes
  silently (8.5 s), `7zFM.exe` opens a `"7-Zip"` 592x416 window, and a 200 KB
  `7z a`/`t`/`x` round trip produces an identical SHA-256 (`pnpm
  test:wine-gui`, ~59 s warm). The 64-bit build page-faults under ARM64EC/FEX
  (`c0000005`/page fault at `0x1400D48B2`), so this is not a general x86-64
  GUI claim. Evidence:
  `experiments/wine-gui/results/2026-11-28T18-45-09Z-wine-gui.json`.
- [x] First D3D9 gate (2026-11-28): a 60 KiB x86-64 PE (`PE machine
  0x8664`) creates a D3D9 `HAL` device under Hangover 11.16, clears, draws one
  triangle, `Present`s and reads back the frame 3/3 — inside `RGB(191,32,32)`,
  outside `RGB(0,0,64)`, `fnv1a32=7a1f26c5` every run. **Renderer is Mesa
  `llvmpipe` under Xvfb, not virgl**; `virpipe` fails with
  `lost connection to rendering server on 8 read -1 22`. Evidence:
  `experiments/d3d9/results/2026-11-28T15-48-41Z-d3d9.json`, `docs/d3d9.md`.
- [x] D3D9 through the browser page's **virgl/WebGL2** host (2026-11-28):
  the same byte-checked sample under native arm64 Wine 10.0 on an 8 GiB
  browser disk, wined3d `GL_RENDERER: "virgl (...)"`, adapter `Red Hat VirtIO
  GPU`, `Present` S_OK, inside `RGB(191,32,32)`, outside `RGB(0,0,64)`,
  `fnv1a32=7a1f26c5`, 3/3 runs (~1.8 s each). Two guest Mesa overrides are
  required: hide `GL_ARB_texture_multisample` (virglrenderer rejects wined3d's
  MSAA array texture) and hide the sRGB extensions (otherwise wined3d picks
  sRGB render targets and the readback is linear-to-sRGB encoded). Gate:
  `pnpm test:d3d9-virgl` (40 s with a warm persistent profile).
  `experiments/d3d9-virgl/README.md`, `docs/d3d9.md`. D3D11/DXVK only after a
  real Vulkan 1.3 capability check; the current guest exposes GL 2.1 / GLES
  3.0 class and a Vulkan 1.2-reporting subset.
- [ ] v64 full-system Windows x64 gate. The measured lab (stripped tiny10)
  now installs, first-boots, binds an e1000 and reaches a local-account
  Explorer desktop — see the checked items below. The remaining open items are
  a non-stripped image with activation, Windows Update completion, official
  Win10 22H2 media and a multi-CPU stability matrix.
  - [x] Writable disk backend exposed as `hda`: in-memory `SyncBuffer` and a
    sparse IndexedDB write-back disk (ADR-0007, `b30f7bf`).
  - [x] q35/AHCI (`8086:2922`) and ACPI; a UEFI option through OVMF with
    writable NVRAM (`b30f7bf`, `fc32c86`). OVMF is selected by
    `/windows.html?uefi=1`.
  - [x] UEFI end to end: OVMF/Secure Boot assets are staged and hash-checked
    by the setup scripts, `/v64.html?uefi=1` sets the firmware, the gate checks
    `capabilities.firmware` plus the guest's `/sys/firmware/efi`, and
    i440fx + `qemu_compatible` is an opt-in gate.
  - [x] Graphics-mode Setup frames on the live canvas (1024×768, PNG evidence
    in the opt-in gate); `capabilities.display` still reports `text-vga`.
  - [x] In-browser installation from rebuilt media: tiny10 23H2's UDF-only
    repack was rebuilt as ISO9660+Joliet, the EnterpriseS KMS key matches the
    ESD's only image, and Setup partitions/formats a 40 GiB IdbDisk, applies in
    2 h 06 min and first-boots Windows 10 Enterprise LTSC 2021. The earlier
    "empty disk list" reading used unreadable media and is not established.
  - [x] Windows desktop: `bootOrder: "hd"` + an e1000 driver CD bind the NIC
    (DHCP + real HTTP through Wisp), a local administrator and OOBE-skip
    registry complete OOBE, and the wm account reaches an Explorer desktop
    (5.1 GiB IdbDisk, `experiments/windows/oobe/`). tiny10 is stripped (Start/
    search do not open); no activation, update completion or post-logon reboot
    is claimed.
  - [ ] Official Win10 22H2 media and a full (non-stripped) image: still
    UDF-only locally; a readable rebuild or an image with an inbox e1000 driver
    is open.
  - [x] Multi-CPU Windows with the multicore JIT: `cpus` accepts 1–8 with ACPI
    forced above 1. The same installed disk that had no sign-in in 62.6 min with
    2 interpreted vCPUs reached the lock screen at 6.4–7.1 min and the `wm`
    Explorer desktop at **16.3 min** with `?cpus=2&smpjit=1`
    (`V64BootSpec.smpJit` → v64 `experimental_smp_jit`); the guest reported
    `NUMBER_OF_PROCESSORS=2`, `wmic cpu` 2 cores / 2 logical processors, and
    kept the e1000/Wisp NIC and real HTTP. That is ~1.3× the 1-CPU JIT desktop
    time. One profile, one run; upstream still calls the multicore JIT
    experimental, and `parallel: true` vCPU workers, a Task Manager Performance
    capture and a stability matrix remain open (`experiments/windows/smp/`).
  - [ ] Windows 11 / nano11: 25H2 boots past OOBE to the lock screen and
    first logon on a host-applied, IndexedDB-preloaded disk under SeaBIOS
    (measured 2026-12-29): after an offline setup-dialog fix and an OOBE
    console skip creating local admin `wm`, the next boot reached the Windows
    11 lock screen (+3550 s), Administrator "Welcome" (+3640 s) and running
    `explorer.exe`, with no bugcheck. The VGA canvas was black after Welcome,
    so a **visible desktop is not yet claimed**. The run used `--no-hpet` and
    lab v64 patches (TSC timekeeping, RDTSC/ARAT); the default patched build
    (ADR-0014) has not booted Windows. Earlier blockers were resolved along the
    way: the HPET phase-0 interrupt (default patch set, ADR-0014), the UEFI
    bootmgr `0xc0000428` rejection (BIOS path), and the 25H2 WinPE kernel
    stall after the FAT ESP/winload handoff. TPM 2.0 is gated on SeaBIOS and
    OVMF, and Secure Boot is wired but not gated (no signed media). Evidence:
    `experiments/windows/nano11/FAT-MEDIA.md`,
    `experiments/windows/nano11/results/2026-12-29-25h2-oobe-to-signin.json`,
    `results/2026-12-29-25h2-lock-screen.png`,
    `results/2026-12-29-25h2-signin-welcome.png`.
  - [x] Reproducible UEFI/TPM assets: OVMF, Secure Boot and libtpms files are
    staged and hash-checked by `pnpm setup:v64`/`setup:v64-demo`.
  - Windows evaluation media (activation not required). tiny10/nano11 are not a
    compatibility baseline.
- [ ] DXVK/VKD3D-Proton only on a real Vulkan 1.3-class surface; currently
  blocked in browsers.
- [ ] Compatibility matrix with reproducible test programs and licenses.
- Steam client remains a long-term, user-supplied-install objective; no
  bundled client, credentials or anti-cheat claims.

## Phase 6 — General-purpose platform

- Portable images, snapshots, offline apps, multiple machines.
- Browser development environments and sandboxed agent machines.
- Native WebMachine applications and a stable SDK/ABI.
- Launcher, image manager, sharing and provenance tooling.

## Non-goals for now

- Cloud execution or remote streaming.
- Reproducing physical PC hardware that browser-native devices can replace.
- A custom CPU ISA or custom Linux port when existing code suffices.
- Frontend polish before the runtime is functional.
