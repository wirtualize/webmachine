# ADR-0007: A persistent IndexedDB disk for v64

- Status: accepted
- Date: 2026-11-28 (revised 2026-11-29)

Evidence labels used below: **Verified** = reproduced in this repository;
**Reported** = upstream v64 documentation/test or vendor statement; **Open** =
not measured.

## Context

v64's public V86 config gives a disk only as an in-memory `ArrayBuffer`
(1–4096 MiB, lost on reload) or a read-only/URL image. Windows 10 x64 Setup
needs a writable target larger than 4 GiB that survives the many minutes — and
any reload — of an install.

v64's disk layer does accept a buffer object of its own that implements
`get`/`set`/`load` plus the write-back contract (`flush`, `close`, `mark`,
`generation`, `get_state`, `set_state`, `check_state`), with `generation` as a
function. That is the extension point, so no emulator patch is required.

## Decision

Add `IdbDisk` (`packages/v64/src/idb-disk.ts`): a sparse, persistent write-back
disk over IndexedDB.

- 1 MiB chunks, one database per disk name (`v64-disk:<name>`); only written
  chunks are stored and unwritten ranges read as zeroes.
- Writes go through a **dirty-chunk cache**: `set()` updates the cached 1 MiB
  record, reads prefer it, and `flush()` (the guest's ATA FLUSH CACHE),
  `close()`/`destroy()` and a 1 s timer commit it. The queue serialises writes
  and flushes so transactions cannot interleave, and the dirty window is capped
  at 32 MiB. *Revised 2026-12-02:* each `set()` used to be its own
  read-modify-write transaction of a whole 1 MiB record on the renderer thread
  that also runs guest code — measured 11.7 MB/s and 5.6 ms per 64 KiB guest
  write while both emulated CPUs spun on the ATA status register. The cache
  measures 311 MB/s and 0.07 ms per set, with the same on-disk format (one
  `{ index, data }` 1 MiB record per chunk, so the preload/dump/patch tools are
  unchanged).
- `generation()` increments per `set()`; `mark`, `get_state`, `set_state` and
  `check_state` implement the snapshot contract, and the first three refuse a
  disk with dirty chunks instead of snapshotting uncommitted data.
- Read errors propagate to the caller instead of becoming zeroes (a zero-filled
  buffer would later be written back over real data).
- `get_buffer` (whole-image reads) is refused above 256 MiB.
- `deleteIdbDisk(name)` removes the database for a clean reinstall.

The SDK exposes it as `V64BootSpec.disk.backend: "idb"` with a stable `name`
(default `v64-hda`) and a 1–65536 MiB range; `"memory"` keeps the
non-persistent `ArrayBuffer` path at ≤4096 MiB. `capabilities.persistence`
reports `["idb-disk"]` (or `["memory-disk"]`).

## How it is wired

- `V64BootSpec` for the Windows 10 lab calls: 24 GiB `hda` (`disk=24576`),
  `backend: "idb"`, name `win10-hda`; `cpus: 1`; `acpi: true`. One core is a
  lab choice, not a limit of the spec (see the revision below).
- CD-first boot (`boot_order: 0x123`); the ISO is still v64's streamed
  `cdrom` with HTTP Range and a probed size.
- `waitForLogin: false`, `autoLogin: false`, empty `cmdline`: the installer has
  no serial shell, so `running` means the emulator started, not that Setup
  drew. The SDK sends one Enter when it sees "Press any key to boot from CD"
  (or ISOLINUX `boot:`), which is the only scripted interaction.
- The lab pages select the backend from the query string:
  `/v64.html?disk=<MiB>&backend=idb&diskname=<name>` and
  `/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=win10-hda`.
- The Windows 10 x64 ISO is served at `/win10.iso` by a dev/preview Range
  middleware in `apps/web/vite.config.ts` from `/home/agent/assets/win10-22h2.iso`.
  It is deliberately outside `public/`, so a production build never copies the
  6.1 GB image into `dist`.

## Evidence

- Manual probe: a random sector written from the guest read back identical
  after a page reload. This shows the IndexedDB disk survives a reload; it is
  not an automated test.
- Opt-in gate: `WM_WIN10=1 pnpm exec playwright test --project=chromium
  tests/browser/windows-setup.spec.ts`. It waits up to 300 s for
  `state === "running"`, then polls the canvas PNG data URL for up to 10 min
  until it exceeds 45,000 chars. It asserts `capabilities.cpus === 1`,
  `persistence === ["idb-disk"]`, a 1024×768 canvas with >1,000 lit pixels and
  a real PNG. One measured run reached the genuine Windows Setup language
  screen in about 3.6 min; the README records roughly 3–5 min across manual
  runs. Without `WM_WIN10=1` (or the ISO) the test skips immediately.

## Revision 2026-11-29: firmware, CPU count and guest RAM

Commits `b30f7bf` (UEFI + 1–8 CPUs), `fc32c86` (writable OVMF vars) and
`01fa6e7` (`extended_memory_size`). The IDB disk decision is unchanged; the
boot spec around it grew the options Windows 11-era media needs.

- `V64BootSpec.firmware: "bios" | "uefi"` (default `"bios"`). `"uefi"` uses
  OVMF (`ovmf-code.fd`, `ovmf-vars.fd`) and forces q35 + ACPI. The vars image is
  loaded with `async: false` so v64 wraps it in a writable `SyncBuffer`: UEFI
  writes NVRAM (boot entries, Secure Boot state) and a URL descriptor is
  read-only (`fc32c86`).
- `cpus` accepts 1–8 and forces `acpi: true` above 1. `capabilities.cpus` and
  `capabilities.smp` report the configured values.
- Guest RAM above 2048 MiB is passed as v64's `extended_memory_size`; wasm32
  linear memory stays at ≤2048 MiB, and handing 4096 MiB to `memory_size` can
  crash the tab (`01fa6e7`; **Reported**: v64's own UEFI Windows test passes
  more memory this way).

Evidence:

- **Verified by run** (2026-11-29, `feat/v64-uefi`): `/v64.html?uefi=1`
  constructs a `V64Machine` with `firmware: "uefi"` (q35 + ACPI implied) and
  `capabilities.firmware` reports `"uefi"`. The Playwright gate asserts the
  firmware, `EFI_OK` from `/sys/firmware/efi` inside the guest and `/dev/sda`;
  see `tests/browser/v64-demo.spec.ts` and `apps/web/v64-results/uefi.json`.
- **Verified by code read** (not a run): `V64Machine` passes
  `firmware: { type: "uefi" }` plus a synchronously loaded vars image when
  `firmware === "uefi"`, and `/windows.html?uefi=1` selects it
  (`apps/web/src/windows-demo.ts:18-19`). The nano11 UEFI tab crash came through
  this page option (`b30f7bf`), so OVMF ran there.
- **Resolved** (2026-11-29, `feat/v64-uefi`): OVMF is staged by
  `scripts/fetch-v64.mjs` and `scripts/prepare-v64-demo.mjs` from the pinned
  v64 checkout. Both files are checked against their upstream SHA-256, then
  copied to `apps/web/public/v64/bios/` (gitignored like the other demo
  assets). A clean checkout no longer needs hand-placed firmware.
- **Resolved** (2026-11-29, `feat/v64-uefi`): `V64Machine.cpus` returns
  `this.spec.cpus`; the unit test covers 1-8 CPUs and `capabilities.cpus`.

## Outcome: the disk is reachable, Setup's enumeration is not

The earlier draft's open question (does the installer see the disk?) is now
answered, and the answer is not what the controller choice predicted.

- **Verified**: Windows 10 22H2 and Windows 8.1 Enterprise x64 evaluation Setup
  both render their real UI but list **no disks** on i440fx IDE, q35 AHCI
  (`8086:2922`), a plain 4 GiB memory disk, a disk with a valid DOS MBR, and a
  disk carrying a formatted NTFS volume (`116910f`, `9d17c10`, `438c170`).
- **Verified**: inside WinPE, Shift+F10 → `diskpart` reports the 24/40 GiB disk
  as `v86 ATA HD`, Type SATA, Online, and `clean` / `create partition primary` /
  `format fs=ntfs quick` / `active` / `assign` produce Volume 1, 39 GB NTFS,
  Healthy. Setup's UI still shows an empty list after that and after Rescan
  (`8117da8`).
- **Verified**: tiny10 23H2 x64 reaches the same empty list; its
  `autounattend.xml` has no `DiskConfiguration`, so nothing pre-partitions the
  target. nano11 25H2 hangs at the Windows logo under BIOS (2/4 GiB, 1–2 CPUs)
  and crashes the tab with the UEFI firmware option (`/windows.html?uefi=1` is
  the only lab page that honours it), so OVMF ran (`b30f7bf`).
  Alpine booting on the same OVMF path is **Reported** in the commit message,
  not covered by a gate.
- **Reported**: v64 verifies Windows 8.1 only *from an existing installed
  image*; installing from the CD is explicitly not verified upstream
  (`src/app/guest_presets.js` at the pin, `06f70a3`).
- **Open**: *why* Setup's own enumeration is empty while the same WinPE can
  partition and format the disk. Candidates are a device-start/problem-code
  state inside Setup, a WinPE loading-order/power-probing requirement, or
  async-backend completion timing; the analysis is in
  `docs/research/windows-disk-enumeration.md` §1 and §4.

The IDB disk is therefore not implicated: neither backend, controller, partition
table nor filesystem changes the result. The next work is Setup-side
(unattended answer file, USB mass-storage target, or a preinstalled image), not
a disk-backend change.

## Consequences and limits

*State update 2026-11-30:* the lab configuration in this ADR is the original
2026-11-28 wiring (24 GiB `win10-hda`, Win10 22H2 media). The measured install
now uses `disk=40960` (40 GiB `IdbDisk`), the readable tiny10 ISO, HD-first boot
and driver/tool CDs; see `docs/windows-install.md` and `experiments/windows/`.

- The Windows 10 lab originally used one emulated CPU (`cpus: 1`, `smp: false`). The spec
  accepts 1–8, but two or more cores still stall the Alpine ISOLINUX ISO path,
  so every Linux/ISO gate stays single-core. A 2026-11-30 2-vCPU boot of the
  installed disk (`experiments/windows/smp/`) started both APs and exchanged
  IPIs, but v64 runs multicore cooperatively through the interpreter unless
  `experimental_smp_jit` is set, and `V64BootSpec` did not expose that option
  or `parallel`; the first attempt reached no sign-in in 62.6 min.

  *Update 2026-11-30:* `V64BootSpec.smpJit` now maps to
  `experimental_smp_jit`. On the same disk `?cpus=2&smpjit=1` reached the `wm`
  desktop in 16.3 min with two guest-visible processors and working
  e1000/Wisp HTTP (`experiments/windows/smp/`). This is an update to the
  measurement, not to this ADR's disk-backend decision; the multicore JIT is
  still upstream-experimental, and `parallel: true` vCPU workers remain
  unmeasured.
- No guest network by default (`net_device: none`, `network: []`), no audio, no
  USB, no GPU, and input only as PS/2 scancodes. `exec` and serial login do not
  apply to the installer. *Update 2026-11-29:* opt-in `network: "wisp"` attaches
  an e1000 over a Wisp relay (ADR-0011); the default is still no NIC.
- *Update 2026-12-31 (ADR-0018):* snapshots of the IDB disk now exist as a
  v64 write-back reference (identity UUID + generation persisted in a metadata
  record at index -1 of the chunks store), not a byte copy;
  `capabilities.snapshots` is true. A disk written after the snapshot is
  refused, including after a reload; host tools that write chunks directly
  bypass the metadata generation. `get_buffer` is still limited to 256 MiB.
- 1 MiB chunk granularity means a real installation writes many chunks;
  IndexedDB quota, eviction and "clear site data" can destroy the disk.
- Writes live in a dirty cache for at most ~1 s (or 32 MiB) before a
  transaction commits them; a crash inside that window loses the newest writes,
  and a crash inside a multi-chunk `set()` can leave it partially applied.
  There is no cross-tab writer lock (pre-existing).
- No installation, reboot-to-desktop or performance claim at the time of this
  ADR. The gate then ended at the Setup language screen; partitioning/formatting
  was verified only from WinPE's `diskpart`, never from Setup itself.
  *Update 2026-11-30:* the readable-media + answer-file lab now installs,
  first-boots, binds an e1000 through driver media and reaches a local-account
  Explorer desktop on the stripped tiny10 image; activation and Windows Update
  completion remain open (`experiments/windows/`).
- ISO streaming needs HTTP Range; a server that ignores `Range` is unsupported.

## References

- `packages/v64/src/idb-disk.ts`, `packages/v64/src/machine.ts`,
  `packages/v64/src/types.ts`
- `apps/web/src/windows-demo.ts`, `apps/web/src/v64-demo.ts`,
  `apps/web/vite.config.ts`, `scripts/fetch-v64.mjs`,
  `scripts/prepare-v64-demo.mjs`
- `experiments/windows/README.md`, `tests/browser/windows-setup.spec.ts`,
  `tests/browser/v64-demo.spec.ts`
- `docs/research/windows-disk-enumeration.md` (failure analysis and workarounds)
- Commits `b30f7bf`, `fc32c86`, `01fa6e7` (firmware/CPU/RAM revision) and
  `116910f`, `9d17c10`, `438c170`, `8117da8`, `06f70a3` (Setup evidence)
- ADR-0002 (x86 backend), ADR-0003 (persistent disk snapshots)
