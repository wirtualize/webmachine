# nano11 (Windows 11 25H2) under v64: where the boot stops

Date: 2026-11-29 · Research only. No tracked code changed, nothing committed.
Worktree: the experiments started at `b30f7bf` with the OVMF vars fix
uncommitted. `main` advanced during the session to `24d5a56`, which includes
`fc32c86` ("load OVMF vars as a writable buffer") and `01fa6e7`
("use extended_memory_size above 2 GiB"). The lab's gitignored
`packages/v64/dist` was rebuilt with both, and every measurement below uses
them; the 4096 MiB row below exercises the new `extended_memory_size` path.
Nothing was committed from this research.

Media: `/home/agent/assets/nano11-25h2.iso`, 2,463,565,824 bytes, SHA-256
`a1e0614372768cbe2d24de74b78a4a97bc1017ea5080dfed1d2125e4a527eb1a`.

Evidence labels: **[V]** verified here (measured in this worktree), **[R]**
reported by upstream v64 docs/tests/presets at the pinned commit, **[U]**
unclear / not measured.

## 1. Verdict

**[V] There is no configuration yet that reaches Windows Setup, but the first
blocker is now isolated to q35.** On **q35** + OVMF, every configuration tried
reaches the TianoCore boot logo (1280×800 GOP mode) after about 280–300 s and
then the page's main thread stops servicing JavaScript entirely:
`page.evaluate` does not return for 60–180 s, the JS heartbeat stops, CPU stays
at ~100% of one core, and there is **no page crash event, no `pageerror`, no
wasm trap, and no `emulator-error`** — the machine stays `state: "running"`,
`error: null`. This is a non-yielding emulator/guest loop, not a renderer crash.

**[V] The same firmware on i440fx + `qemu_compatible` gets past that point.**
OVMF runs its BDS, prints `BdsDxe: loading/starting Boot0001 "UEFI QEMU
DVD-ROM"` at ~290 s and (without a key press) falls through to
`Boot0002 "EFI Internal Shell"` and a `Shell>` prompt at ~300 s, with the page
responsive and CPU dropping to ~36 %. With Enter delivered every 1.5 s it
starts **Boot0001 (the CD)** instead. The loader then **does read the ISO**:
at t=405 s the Range server had served **135 MB in 30 s** (~4.5 MB/s) to the
guest. After that burst the reads stop and the screen stays on the TianoCore
logo for **20.5 min** (page responsive, CPU ~107 %, no further I/O, serial
unchanged). So:

1. **q35 + OVMF is the first blocker** — a platform-specific v64/OVMF hang at
   the graphics-console/BDS transition (not storage, not Windows).
2. **On i440fx the next blocker is the Windows loader itself** — after the
   initial CD reads it spins on the CPU at the TianoCore logo without touching
   the CD again. The SDK's ISO is an asynchronous HTTP Range disk (upstream
   documents it as ~9× slower than a synchronous one), which explains the slow
   first burst but not the following 20 min without I/O.

**[V] Neither stall is Windows 11-specific.** The Windows 8.1 evaluation ISO
(`win81-eval-ja`) freezes at the identical q35 point, same canvas transition,
same silence; on i440fx + `qemu_compatible` it also reaches `BdsDxe` →
`Boot0001`, reads the CD, then sits at the TianoCore logo for 15.2 min at
~107 % CPU with no I/O — the same second stall as nano11. So both blockers are
upstream of any Windows 11 requirement (TPM 2.0, Secure Boot, CPU model, 4 GB
RAM), and the i440fx loader stall is a **v64 browser-path** problem, not a
Windows 11 one.

**[V] The BIOS path is not an alternative.** SeaBIOS gets nano11 to the Windows
boot logo and stalls there for >15 min (prior workstream observation; not
re-run here). Windows 11 Setup additionally requires UEFI + TPM 2.0 + Secure
Boot; the SDK exposes UEFI but not TPM or Secure Boot (§7).

Classification: **not a Windows 11 requirement** (Win8.1 reproduces the q35
hang) and **not an SDK wiring gap** for the hang itself (the direct V86
harness bypasses the SDK and freezes identically). It is a **v64/OVMF q35
platform defect**: q35 stops yielding at the console/BDS transition, while the
same OVMF on i440fx + `qemu_compatible` proceeds. Whether the q35 loop is in
the emulator core, in OVMF after an ASSERT, or in a q35 device model is not
yet separated (§8). On i440fx the loader does run and read the CD, then
stalls without I/O for 15–20 min (Win8.1 and nano11 alike); the **asynchronous
CD** explains the slow first burst but not that spin, so a **v64 CPU/device bug
in the Windows loader path** is the leading remaining hypothesis (H4).
Secondary findings: real **SDK wiring gaps** (then: no `cpu_features`, no
Secure Boot, no TPM, no `qemu_compatible`/i440fx+UEFI option; the last three
have since been implemented) and a **test gap** — the repository's "boots
Alpine through OVMF UEFI" Playwright test never enabled UEFI at all (§6; fixed
by `feat/v64-uefi`).

## 2. What was measured, and how

Two harnesses, both against the running lab (`http://127.0.0.1:4173`) and a
throwaway static server on `127.0.0.1:4188` serving the same pinned
`apps/web/public/v64` build, the SDK's `IdbDisk`, extra OVMF assets from
`/tmp/opencode/assets`, and the ISOs with HTTP Range support.

1. **SDK path (the real lab page).**
   `http://127.0.0.1:4173/windows.html?uefi=1&machine=q35&cpus=2&mem=2048&disk=40960&iso=/nano11.iso&diskname=…`
   → `apps/web/src/windows-demo.ts` → `V64Machine` → `new V86(...)`.
2. **Direct V86 harness** (`/tmp/opencode/harness/index.html`) that reproduces
   upstream's `tests/uefi/windows_setup.mjs` options and adds the knobs the SDK
   does not expose (`cpu_features`, `jit_switches`, `disable_jit`, `gfx`,
   `vram`, `secure_boot`, `debug_console`, `extended_memory_size`,
   `qemu_compatible`, a periodic Enter key (`keys=1`), and a synchronous ISO
   as `ArrayBuffer` (`sync_iso=1`)).

Instrumentation in both: `page.on("console" | "pageerror" | "crash" |
"requestfailed")`, `window.machine.state/error/stats()`, serial text, canvas
size/hash/lit-pixel count, per-tick screenshots, a 5 s in-page heartbeat
(`setInterval`), and RSS/CPU sampled only from the probe's own Chromium process
tree (identified by a unique `--wm-probe-tag` launch switch, never by pkill).

Artifacts: `/tmp/opencode/runs/<tag>/` (screenshots + `log.txt`),
`/tmp/opencode/runs-*.out`, harness in `/tmp/opencode/harness/`,
probes `/tmp/opencode/nano-lite.mjs` and `/tmp/opencode/nano-probe.mjs`.

## 3. The failure, exactly

Reproduction (SDK page, direct V86 harness gives the same):

```
uefi=1&machine=q35&cpus=2&mem=1024&disk=40960&diskname=nano-h1g
```

Timeline from `/tmp/opencode/runs/h-uefi-2cpu-1g/log.txt`:

| t | observation |
| --- | --- |
| 0–290 s | canvas 720×400, black; serial empty; page responsive; CPU ~100 % of one core; RSS ~600–700 MB, flat |
| 294 s | canvas becomes 640×480, still black (OVMF mode change) |
| 304 s | canvas 1280×800, **11,194 lit pixels, 64 colours** — the TianoCore logo; serial receives `ESC[2J ESC[01;01H ESC[=3h` four times (OVMF console reset) |
| 314 s | `page.evaluate` times out (12 s budget) |
| 331 s | times out again |
| 348 s | times out again → run stopped; `crashed=false`, `error=null`, `state=running` |

The same run on the SDK page produced the logo screenshot
`/tmp/opencode/runs/sdk-uefi-2g/t0280.png` (TianoCore "Open Platform Firmware
Development" logo) and then no further snapshot: the page never answered
another `evaluate`. The final SDK-page run of the exact lab configuration
(`mem=2048`, `cpus=2`, 40 GiB IdbDisk, `/tmp/opencode/runs/doc-nano-sdk/`)
froze at t=280 s (first evaluate timeout), with `crashed=false`, no
`pageerror`, `state="running"` and `error=null`; its tab was closed at t=475 s
(host memory pressure, **[U]**), and no further frame was captured.

What is *not* happening **[V]**:

- `page.on("crash")` never fires; the browser stays connected.
- No `pageerror`, no unhandled rejection, no V8 stack.
- `V64Machine` never sets `error`; `state` stays `running`.
- No `emulator-error` / `emulator-panic` listener call in the direct harness.
- RSS does not grow around the freeze (≈740–780 MB total for the browser
  tree), so this is not a wasm-memory/OOM death in these runs.
- The in-page `setInterval` heartbeat stops, i.e. the renderer's JS event loop
  is blocked, not merely slow to answer CDP.

The only "target closed" cases happened when two probes ran concurrently on
this shared host (swap full, other workstreams' browsers active) and are
attributed to host memory pressure, not to v64 **[U]**. They are not counted
as v64 results.

A JS stack could not be obtained because nothing throws: Chromium was launched
with `--js-flags=--stack-trace-limit=100` (and `--enable-precise-memory-info`)
and both `pageerror` and `window.onerror` stayed silent; the renderer is inside
a wasm call, not handling an exception. A native stack would need ptrace into
the renderer, which `kernel.yama.ptrace_scope=1` forbids for a non-child.

### q35 vs i440fx + `qemu_compatible`

This is the discriminating pair. Same OVMF, same ISO, same 1280×800 console,
same `cpus=2`, `mem=1024`, no disk:

| | q35 | i440fx + `qemu_compatible: true` |
| --- | --- | --- |
| TianoCore logo at 1280×800 | yes (~270–304 s) | yes (~270 s) |
| `BdsDxe:` on serial | **never** | `BdsDxe: loading Boot0002 "EFI Internal Shell"` at ~290 s |
| After the logo | JS thread blocks (>60 s, heartbeat stops) | page stays responsive; CPU drops to ~36 % at the shell |
| CD boot option | not reached | `Boot0001 "UEFI QEMU DVD-ROM QM00003"` from `PciRoot(0x0)/Pci(0x1,0x1)/Ata(Secondary,Master)` starts at ~290 s when Enter is sent |
| Verdict | **v64/OVMF q35 hang** | **BDS works; loader progress is the next problem** |

Without keys, the i440fx run lands in the UEFI Shell and maps the CD:
`/tmp/opencode/runs/h-i440fx/t0300.png` shows
`FS0: Alias(s): CD0c1:;BLK2:` and `BLK1: … /Ata(0x0)/CDROM(0x0)`, i.e. the
ISO is readable as a UEFI filesystem on the IDE CD. With Enter every 1.5 s
(`/tmp/opencode/runs/h-i440fx-keys/`), the i440fx run prints

```
BdsDxe: loading Boot0001 "UEFI QEMU DVD-ROM QM00003 " from PciRoot(0x0)/Pci(0x1,0x1)/Ata(Secondary,Master,0x0)
BdsDxe: starting Boot0001 "UEFI QEMU DVD-ROM QM00003 " from PciRoot(0x0)/Pci(0x1,0x1)/Ata(Secondary,Master,0x0)
```

and then nothing for 4.5 min: the canvas keeps the TianoCore logo hash,
serial is empty, the page remains responsive and CPU stays ~108 %. That is
where Windows' `\EFI\BOOT\BOOTX64.EFI`/boot manager is running (or waiting on
CD reads). Without Enter, the CD's 5 s "press any key" window expires and BDS
starts the EFI Shell instead — proving the BDS and the 1280×800 console path
themselves are healthy on i440fx.

The SDK cannot express this working combination: `machineType: "i440fx"` +
`firmware: "uefi"` is accepted, but `machine.ts` never passes
`qemu_compatible: true`, which `docs/uefi.md` says OVMF requires on i440FX
("OVMF expects QEMU's PC layout … That is v86's `qemu_compatible` layout, so
UEFI requires it"). **[V]** from source, **[R]** from the doc.

### A synchronous CD was attempted and is not feasible at 2.4 GB

To test the async-CD hypothesis directly I fetched the whole nano11 ISO into
an `ArrayBuffer` and passed `cdrom: { buffer }` (synchronous) with a 512 MiB
guest on i440fx. The fetch/allocation failed with `pageerror: Failed to fetch`
within 5 s (`/tmp/opencode/runs-sync.out`): a 2.4 GB `fetch().arrayBuffer()`
is beyond what the renderer/V8 would allocate here (and a sync copy into wasm
memory plus 512 MiB of guest RAM would approach the 4 GiB wasm32 ceiling).
So the async-CD hypothesis needs either a **trimmed bootable WinPE ISO**
(boot files + `boot.wim`, a few hundred MB) or a synchronous file backend
(File System Access / worker), not the full ISO. **[V]**

### OVMF's debug console is not usable as a diagnostic here

With `debug_console: true` the page closed at ~47 s, right after OVMF's first
line (`SecCoreStartupWithStack(0xFFFCC000, 0x820000)`), before any DXE
message. So we could not capture the OVMF DEBUG log in the browser
(upstream's Node test does capture it for the Secure Boot case). **[V]**

## 4. Matrix (one variable at a time)

Stop condition: first config reaching Setup's language screen. None did.
All UEFI rows use q35 + ACPI unless noted. "freeze" = §3 signature.

| # | Firmware | CPUs | RAM | VRAM | ISO | Other | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | UEFI OVMF | 2 | 2048 | 8 MB | nano11 | SDK page, 40 GiB IdbDisk | freeze after logo, t≈270–300 s **[V]** |
| 2 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | 40 GiB IdbDisk | freeze, logo at 304 s **[V]** |
| 3 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | no disk | freeze, same signature **[V]** |
| 3b | UEFI OVMF | 4 | 4096 | 8 MB | nano11 | no disk, `extended_memory_size` | **logo at 270 s, freeze at 280 s**, same signature, RSS flat 750 MB **[V]** |
| 4 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | `gfx=none` | freeze at mode switch, canvas never updates **[V]** |
| 5 | UEFI OVMF | 2 | 1024 | 4 MB | nano11 | — | 1280×800 chosen anyway, freeze **[V]** |
| 6 | UEFI OVMF | 2 | 1024 | 16 MB | nano11 | — | same, freeze **[V]** |
| 7 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | `jit_switches=x64_loops=0` | mode switch (lit=0), freeze **[V]** |
| 8 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | `jit_switches=x64_page=0` (page tier off) | identical freeze at 1280×800 **[V]** |
| 9 | UEFI Secure Boot (`ovmf-secure-code.fd` + `ovmf-vars-ms.fd`) | 2 | 1024 | 8 MB | nano11 | MS keys enrolled | identical freeze at 1280×800 **[V]** |
| 10 | UEFI OVMF | 2 | 1024 | 8 MB | Win8.1 eval | no disk | identical freeze, logo at 301 s **[V]** |
| 11 | UEFI OVMF | 1 | 512/1024 | 8 MB | nano11 | — | JS thread blocked for >180 s at a time during SEC; no monitoring possible **[V]** |
| 12 | UEFI OVMF | 2 | 512 | 8 MB | Alpine 3.24 | SDK page, 64 MiB IdbDisk | 1280×800 at ~280 s (empty frame), tab closed at ~285 s during host memory pressure — **inconclusive** **[U]** |
| 13 | SeaBIOS | 2 | 2048 | 8 MB | nano11 | q35/i440fx | prior workstream: Windows logo, no progress >15 min **[R]** |
| 14 | UEFI OVMF | 2 | 1024 | 8 MB | nano11 | **i440fx + `qemu_compatible`**, no keys | logo ~270 s, `BdsDxe` starts the EFI Shell, `Shell>` at ~300 s, page responsive, CPU 36 % **[V]** |
| 15 | UEFI OVMF | 2 | 2048 | 8 MB | nano11 | **i440fx + `qemu_compatible`**, Enter every 1.5 s | `BdsDxe` starts **Boot0001 (CD)** at ~290 s; ISO read at ~4.5 MB/s for one burst, then no I/O and no screen change for **20.5 min**; page responsive, CPU ~107 % **[V]** |
| 16 | UEFI OVMF | 2 | 512 | 8 MB | nano11 | i440fx, `sync_iso=1` (full ISO as `ArrayBuffer`) | `fetch().arrayBuffer()` failed (<5 s); not feasible at 2.4 GB **[V]** |
| 17 | UEFI OVMF | 2 | 1024 | 8 MB | **Win8.1 eval** | i440fx + `qemu_compatible`, Enter | `BdsDxe` starts Boot0001, CD read, then **15.2 min** at the TianoCore logo, no I/O, CPU ~107 % **[V]** |

Not exercised: `cpu_features=x86-64-v1/v2/v3` on the SDK page (the spec has no
such field, §7); the v2 harness run was closed at 10 s together with a
concurrent run (host memory pressure suspected **[U]**) and produced no data.
`cpu_features` *is* accepted by the direct harness,
but rows 4–9 already show the blocker is not CPU-feature dependent: the
default `cpu_type: "x86_64"` already carries every released extension
(§5), and the page-tier/JIT switches changed nothing.

TPM 2.0 was **not testable**: `bios/libtpms.wasm` exists upstream and was
downloaded, but `build/v86-tpm.js` is not committed (the URL returns 404; it is
generated by v64's Makefile), and the SDK has no `tpm` field. Building it
needs the v64 toolchain, not present in `experiments/v64/.cache`. **[V]**

Secure Boot assets *were* fetched and verified against the hashes documented in
`docs/uefi.md`:

| file | SHA-256 | matches docs |
| --- | --- | --- |
| `ovmf-secure-code.fd` | `32807682a9e5c0e2d192ecb6077941d4be8bcfa6b9cd6e60830c3a9f48c0555a` | yes |
| `ovmf-vars-ms.fd` | `939b65c9cde1c802fa5fee66c76e83b9da3ad0bc27c17d03a9a6da9f710e6253` | yes |
| `libtpms.wasm` | `90be68ea3cb48371fa70bcbe52f06e482f9939165e20ac5dd5feacd8c2bc2f5f` | yes (docs/tpm.md) |

(They are in `/tmp/opencode/assets`, not staged in the repository.)

## 5. What upstream says about Windows 11 (and why it does not cover this)

- **Windows 11 was never tried upstream.** The Windows 11 guest preset is
  `verified: false`, basis "Windows 8.1's devices …, its Setup under Secure
  Boot with Microsoft's keys …, the TPM 2.0; **Windows 11 itself was never
  tried here**", with the listed issue "Windows 11 asks for a supported
  processor model: v86's is not on Microsoft's list".
  [R] `src/app/guest_presets.js` at `bc033e2…` (lines ~131–141).
- The Windows 11 preset's *machine* is q35 + UEFI + Secure Boot with
  Microsoft keys + TPM 2.0 + 4 GiB. That matches the requirements, but the
  basis is Windows 8.1 experiments plus the firmware/TPM tests — not a
  Windows 11 boot. [R] same file, lines ~60–66.
- The only Windows installer test is
  `tests/uefi/windows_setup.mjs`: **Windows 8.1 x64** through OVMF, Q35,
  **2 GiB**, `graphics_adapter: "bochs_vga"`, GOP at 1280×800, a
  **synchronous** `ReadOnlyOverlayDisk(ISO)` (not a URL), Enter ×8 at the
  "Press any key" prompt, Setup's first page at ~60 s (Secure Boot ~65 s,
  4 GiB ~75 s). It attaches **no hard disk** and stops at the first page.
  [R] `tests/uefi/windows_setup.mjs`; `docs/uefi.md` "Windows" section.
  **This is the sharpest contrast with our runs:** the same OVMF, guest
  (Win8.1), q35 and 1280×800 reach Setup in Node, while in this browser build
  q35 hangs at BDS and i440fx stalls in the loader.
- Windows 8.1 itself is verified only **from an existing installed image**
  (`tests/x64/windows_boot.mjs`); installing from CD was not verified.
  [R] same preset, `docs/windows-nt.md`.
- CPU: `docs/x86-64.md` states x86-64-v2 is needed by "RHEL 9, Windows 11
  24H2", and that with `cpu_type: "x86_64"` and **no** `cpu_features` the CPU
  has all of v3 (SSSE3/SSE4.x/XSAVE/AVX/AVX2/FMA/BMI/LZCNT/MOVBE). So the
  default CPU already exceeds Windows 11's stated requirement; nothing here
  needs `x86-64-v2` explicitly. [R]
- The async-vs-sync disk issue is documented: an asynchronous read "arrives
  only after the emulator finishes a batch of instructions"; with synchronous
  local reads Windows 8.1's BIOS disk phase fell from ~180 s to ~20 s, and
  disks loaded from a URL "still read asynchronously". [R] `docs/sata.md`
  "Synchronous reads decide how fast Q35 boots in the browser". Our SDK
  feeds the ISO as `{ url, async: true }` (`packages/v64/src/machine.ts`),
  whereas upstream's verified Windows test uses a synchronous overlay.
- No upstream issue reports this hang. Searches for "windows 11", "crash",
  "trap" in `speedyHKjournalist/v64` issues return only IR-tooling PRs.
  [R] GitHub search API, 2026-11-29.

## 6. Test gap in this repository (important for "Alpine boots under UEFI")

**[V]** `apps/web/src/v64-demo.ts` never reads `?uefi` and never passes
`firmware`. The Playwright test

```ts
test("boots Alpine through OVMF UEFI with an IDE disk", …)
  await page.goto("/v64.html?uefi=1&disk=64&acpi=1", …)
  expect(capabilities.acpi).toBe(true)
  expect(capabilities.persistence).toEqual(["memory-disk"])
```

therefore boots **SeaBIOS**, not OVMF: `?uefi=1` is ignored, and the
assertions do not check firmware. The only browser code path that actually
sets `firmware: "uefi"` is `apps/web/src/windows-demo.ts`. So the claim
"Alpine boots fine under the same UEFI" is not backed by that test; my direct
Alpine UEFI attempts reached the same 1280×800 transition and then the tab was
closed under host memory pressure, which is **inconclusive** **[U]**. This
should be fixed before UEFI is called verified in `STATUS.md` (no change made
here, per the research-only brief).

## 7. SDK wiring gaps found while testing

`packages/v64/src/types.ts` / `machine.ts`:

| Gap | Consequence |
| --- | --- |
| no `cpu_features` in `V64BootSpec` | v64's presets (`x86-64-v1/v2/v3`) cannot be selected; the default is v3-class, so not the current blocker, but the documented Windows 11 requirement cannot be pinned or tested |
| no `secure_boot` / `secureBootKeys` | `ovmf-secure-code.fd` + `ovmf-vars-ms.fd` exist upstream and were fetched here, but the SDK always uses `ovmf-code.fd` + empty `ovmf-vars.fd`; Windows 11 Setup requires Secure Boot |
| no `tpm` | TPM 2.0 (required by Windows 11 Setup) cannot be attached; plugin file is not staged and `build/v86-tpm.js` is not committed |
| ~~no `extended_memory_size`~~ | **fixed during this session** by `01fa6e7`; `memoryMiB > 2048` now maps the excess to `extended_memory_size` (present in `src` and in the rebuilt `dist`). No measured row needed it |
| `VRAM_BYTES = 8 MiB` fixed; `display` is not wired to `vram_size` | cannot change the GOP mode list (although rows 5–6 show 1280×800 is chosen regardless) |
| ISO always `{ url, async: true }` | the slow asynchronous CD path, unlike upstream's verified synchronous overlay |
| `get cpus(): 1` returns a constant | capability reporting is wrong for multi-CPU machines (cosmetic here) |
| no `qemu_compatible` for `machineType: "i440fx"` + `firmware: "uefi"` | the one browser configuration that gets past the q35 hang is not expressible through `V64BootSpec`; `docs/uefi.md` says OVMF on i440FX requires it |
| `windows.html` does not expose artifact URLs or firmware variants | Secure Boot/TPM experiments need a custom harness or code changes |

Loading the NVRAM as a writable synchronous buffer (now `fc32c86`) changes
nothing about the freeze: Secure Boot with `ovmf-vars-ms.fd` reached the same
point **[V]**.

**Status after this research (2026-11-29, `main`).** The SDK wiring rows above
have since been closed by `feat/v64-uefi` and `feat/v64-tpm`: `tpm`,
`secureBoot`, `cpus > 1`, the UEFI/Secure Boot artifact URLs, the synchronous
ISO for UEFI, and `qemuCompatible` (auto-enabled for i440fx + UEFI, rejected on
q35) are all in `V64BootSpec`. The i440fx + OVMF Alpine path now boots in
**130.9 s** with `EFI_OK` and `/dev/sda`, and q35 + OVMF + Alpine is a gated
Playwright path with the synchronous ISO. Neither Windows stall has been
re-run against that synchronous path: the q35 hang and the post-read loader
spin are still the blockers for Windows media.

## 8. Root cause: what is proven, what is hypothesis

Proven **[V]**:

1. On **q35**, the freeze is at the **OVMF GOP mode switch / BDS entry**,
   after the console is initialized at 1280×800, before any `BdsDxe: starting
   Boot…` line appears on serial. The same OVMF on **i440fx +
   `qemu_compatible`** passes this point and runs BDS.
2. On q35 it is independent of: guest OS (nano11 vs Win8.1), disk attached or
   not, RAM 512/1024/2048/4096, CPUs 1/2/4, VRAM 4/8/16, canvas adapter
   (`none` vs `bochs_vga`), Secure Boot on/off, x64 page tier on/off, loop JIT
   on/off. It is **not** independent of machine type: i440fx works.
3. It is a **non-yielding execution**, not a crash or a device error: no
   crash/trap/emulator-error, `state=running`, CPU ~100 %, JS event loop
   blocked.
4. The main-thread block explains the earlier "page crashes ~4 min after
   start" report: at ~4 min the boot reaches this point; whether the tab is
   later reaped depends on host memory pressure.
5. **The browser run looks interpreted, not page-tier compiled.** OVMF reaches
   the TianoCore logo at ~280–300 s in every row; upstream documents SEC as
   "about 4 minutes (541 million instructions)" interpreted and "the Shell is
   reached in about 10 s" compiled. Our host is ~1.7× slower than upstream's
   reference for Alpine (SDK boot ~70 s vs ~40 s), not 30×, so the release
   wasm build appears not to compile OVMF's read-only flash pages here. That
   is a second, independent discrepancy with the pinned tree's documented
   behaviour and should be checked against a release build of the same
   commit (`TEST_RELEASE_BUILD=1` in upstream's tests).

Hypotheses, in order of current evidence **[U]**:

- **H1 — A q35-specific non-yielding loop in the emulator.** The session
  budget is not returned from some q35 device/ACPI/console path once the guest
  enters the 1280×800 framebuffer/BDS code. Disabling the page tier and the
  loop JIT did not help, and i440fx does not reproduce it, so it points at a
  q35 device model or the q35 platform description rather than at the CPU
  core. (An OVMF `CpuDeadLoop` after a DEBUG `ASSERT` would look the same, but
  then the assertion would be q35-specific — see H2.)
- **H2 — OVMF hits a q35 ASSERT that only the debug console would show.** The
  OVMF here is a DEBUG build (`docs/uefi.md`), so an assertion prints to port
  0x402 and then dead-loops; with `debug_console` off we see only the spin,
  and with it on the page dies at 47 s, so we cannot read the assertion.
  Candidate areas: q35 PCI/ECAM/ACPI layout, the SATA/AHCI option ROM path,
  or the graphics console.
- **H3 — Async CD explains the slow start, not the final stall.** Once BDS
  starts the CD on i440fx the loader reads at ~4.5 MB/s for a burst (135 MB in
  30 s measured at the server), consistent with boot.wim loading over an
  asynchronous backend (upstream documents ~9× slower than sync). Then reads
  stop entirely for 20 min while the CPU stays at ~107 %, so throughput alone
  does not explain the stall. A synchronous/trimmed ISO is still the right
  control, but H4 (below) now looks at least as likely.
- **H4 — The Windows boot manager/winload hits a v64 CPU/device bug.** It runs
  (BdsDxe hands off, the CD is read), then spins without I/O. Candidate causes:
  an instruction/feature the loader uses, a timer/APIC behaviour, or the
  graphics handoff. **Control run:** Win8.1 on the same i440fx path stalls
  identically (15.2 min, no I/O), so this is not Windows-11-specific. The same
  OVMF + Win8.1 combination reaches Setup in upstream's Node test, so the
  differentiator is the browser/release path (devices, async disk, or the
  release wasm's JIT), not the guest.

Not the cause of the q35 hang: Windows 11 requirements (Win8.1 reproduces),
CPU features (default is v3-class), memory size, CPU count, VRAM, canvas,
Secure Boot, TPM (not attached), page tier. Machine type **is** a factor
(q35 hangs, i440fx proceeds).

## 9. Recommended next experiments (in order)

1. **q35 vs i440fx in upstream's Node harness, with a synchronous overlay.**
   Clone v64 at `bc033e2…` and run
   `WIN_ISO=/home/agent/assets/nano11-25h2.iso node tests/uefi/windows_setup.mjs`
   (needs `make`/wasm32/Closure, i.e. `pnpm setup:v64`), once as-is (q35) and
   once with `MACHINE=i440fx`. This separates H1/H2 (q35-only, browser or
   emulator) from H3 (async CD) and from "release build vs source build".
2. **Get OVMF's DEBUG log out of the browser.** Either add a wasm-side ring
  buffer for the debug console (instead of per-byte JS events), or run the
  Node harness with `debug_console: true` and read
  `debug-console-output-byte`. The last line before the spin identifies the
  ASSERT/H2.
3. **Reproduce with a minimal synchronous WinPE ISO** (boot files +
   `boot.wim`, El Torito EFI image) as `cdrom: { buffer }` with 512–1024 MiB
   guest RAM, on i440fx + `qemu_compatible`. If it reaches Setup, the async CD
   was the blocker; if it still spins at the logo without I/O, H4 (loader/v64
   bug) stands and the async CD only made the first burst slow.
4. **Then stage the Windows 11 machine properly:** i440fx + `qemu_compatible`
   (or a fixed q35), `cpu_features: "x86-64-v2"`, `secure_boot: true` with
   `ovmf-secure-code.fd` + `ovmf-vars-ms.fd`, `tpm: { version: "2.0" }`
   (build/stage `v86-tpm.js` + `libtpms.wasm`), 4 GiB via the new
   `extended_memory_size` path, `disk >= 64 GiB`, and a key press inside the
   CD's 5 s "press any key" window (the SDK sends none today).
5. **Fix the UEFI test** so `?uefi=1` actually sets `firmware` and assert
   `capabilities`/firmware, then re-record `STATUS.md`. (Out of scope for
   this research task.)

## 10. Reproduction assets

- Lab page (SDK): `http://127.0.0.1:4173/windows.html?uefi=1&machine=q35&cpus=2&mem=2048&disk=40960&iso=/nano11.iso&diskname=nano11-doc`
- Throwaway harness: `node /tmp/opencode/harness/server.mjs` (port 4188),
  `http://127.0.0.1:4188/?fw=uefi&cpus=2&mem=1024&heartbeat=1`
- Probes: `node /tmp/opencode/nano-lite.mjs <tag> <seconds> "<query>"`,
  `node /tmp/opencode/harness/probe.mjs <tag> <seconds> "<query>"`
- Evidence: `/tmp/opencode/runs/h-uefi-2cpu-1g/` (screenshots + log),
  `/tmp/opencode/runs/sdk-uefi-2g/t0280.png` (TianoCore logo),
  `/tmp/opencode/runs/h-win81-uefi/`, `/tmp/opencode/runs/h-nopage/`,
  `/tmp/opencode/runs/h-noloops/`, `/tmp/opencode/runs/h-vram4/`,
  `/tmp/opencode/runs/h-vram16/`, `/tmp/opencode/runs/h-sb2/`,
  `/tmp/opencode/runs/h-512/`, `/tmp/opencode/runs/h-512-2cpu/`,
  `/tmp/opencode/runs/h-4cpu-4g/`, `/tmp/opencode/runs/doc-nano-sdk/`,
  `/tmp/opencode/runs/h-i440fx/`, `/tmp/opencode/runs/h-i440fx-keys/`,
  `/tmp/opencode/runs/h-i440fx-long/`, `/tmp/opencode/runs-win81-i440fx/`.
- Extra firmware (not staged, not committed): `/tmp/opencode/assets/bios/`.

## Update 2026-11-30: the q35 stall was the streaming CD

The q35/OVMF freeze in §1 was measured with the full 2.3 GB ISO as an
**asynchronous HTTP Range CD**. The UEFI path later changed to load the CD
synchronously (OVMF's ATAPI driver deadlocks on the lazy Range CD). A retest
with a 598 MB boot-only ISO9660+Joliet rebuild (`experiments/windows/nano11/`)
on **q35 + OVMF, 2 vCPU, 1536 MiB, no disk** reached **BDS in ~4.5 minutes**
and then the UEFI Shell, with the page responsive and no crash. BDS attempted
`Boot0001` (the CD), OVMF's ATAPI start **timed out**, and it fell through to
the Shell; the hand-built trimmed medium is not a bootable Windows image. The
full 2.3 GB ISO never loaded synchronously even at 512 MiB.

So the **q35 platform-defect classification is superseded for this
configuration**: the BDS stall was tied to the streaming CD. Remaining nano11
blockers are the synchronous-load size limit (a complete trimmed medium or a
streaming OVMF CD) and WinPE's UDF readability, not q35. Evidence:
`experiments/windows/nano11/results/2026-11-30-nano11-sync-trim.json`.
The original async measurements above remain valid for what they tested.

## Sources

- Pinned v64 tree `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`
  (https://github.com/speedyHKjournalist/v64): `docs/uefi.md`,
  `docs/x86-64.md`, `docs/tpm.md`, `docs/windows-nt.md`, `docs/sata.md`,
  `tests/uefi/windows_setup.mjs`, `tests/uefi/secure_boot.mjs`,
  `src/app/guest_presets.js`.
- Local: `packages/v64/src/machine.ts`, `packages/v64/src/types.ts`,
  `apps/web/src/windows-demo.ts`, `apps/web/src/v64-demo.ts`,
  `tests/browser/v64-demo.spec.ts`, `STATUS.md`,
  `docs/research/windows-disk-enumeration.md`.
- Hashes checked here against `docs/uefi.md` and `docs/tpm.md` (table in §4).
