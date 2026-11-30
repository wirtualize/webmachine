# Windows Setup on v64

Can the pinned v64 emulator boot an unmodified Windows installation ISO to the
real Windows Setup UI inside headless Chromium, using only browser storage as
the target disk — and can that disk be installed onto? This directory documents
the experiment and the opt-in gate that checks it. It is **not** a claim that
Windows installs or boots: Setup reaches its disk screen and lists nothing,
while WinPE's own `diskpart` partitions and formats the same disk.

Media under test: Windows 10 22H2 x64, Windows 8.1 Enterprise x64 evaluation
(Japanese), tiny10 23H2 x64, nano11 25H2 (stripped Windows 11).

Evidence labels: **Verified** = reproduced on this host in this repository;
**Reported** = upstream v64 documentation/test or vendor statement;
**Open** = not measured. Commit references are to `main`.

## Proven results (2026-11-28 and 2026-11-29)

With the ISO attached as a CD-ROM and a 24 GiB sparse IndexedDB disk as
`hda`, v64 boots the DVD through SeaBIOS, Windows Setup loads, and the
1024x768 bochs-VGA canvas shows the genuine **Windows Setup language screen**
(Install language: English (United States), Time and currency format: English
(United States), Keyboard: US, `Next`). Pressing `Next` reaches the
"Install now" screen. Everything after this table records what happens from
there.

Measured on this host:

| Fact | Value |
| --- | --- |
| Host | i5-11400F, 6 logical CPUs, Linux, headless Chromium (Playwright 1.65) |
| Page | `/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=win10-hda` |
| Emulator | v64 pinned release build (see `experiments/v64/README.md`) |
| Guest RAM | 2048 MiB |
| Guest CPUs | 1 (`smp: false`) |
| Disk | 24 GiB IDE, `idb-disk` backend, 1 MiB sparse chunks |
| Display | 1024x768 bochs VGA canvas |
| `machine.capabilities` | `cpus: 1`, `persistence: ["idb-disk"]`, `network: []`, `display: ["text-vga"]` |
| Run to `state === "running"` | SeaBIOS/DVD started; this is **not** the Setup UI |
| `running` → language screen | roughly 3–5 minutes on this host (repeated manual runs) |
| Canvas data URL at the language screen | ~54,000 chars (PNG ~41 KB) |

ACPI is requested by the lab page (`acpi: true`); `machine.capabilities`
exposes `acpi: true` and the gate asserts it. The SDK still labels the display
`text-vga`; Windows Setup is drawing a graphics-mode frame through the same
canvas.

q35/AHCI is now selectable (`?machine=q35`): Alpine on q35 sees `/dev/sda`
through `ata4/ata6` SATA, so the disk attaches, and the controller is the
standard `8086:2922` ICH9 AHCI (class `010601`). **Windows 10 Setup still
lists no disks**: i440fx IDE, q35 AHCI and a plain 4 GiB in-memory disk all
reach "Select the driver to install" with an empty list and the automatic
"media driver … is missing" dialog. The backend is therefore not the cause, and
neither is a missing driver: WinPE's storage stack binds this controller well
enough for `diskpart` to partition and format the disk (below). The unattended
run (§ "unattended/") then showed Setup's engine logging Disk 0 as supported,
so the empty list itself is **not established as an enumeration bug**: the
local media's WinPE cannot read `sources\install.esd`, and the dialog's text is
about that missing medium. Installing Win10 is not claimed.

The same happens with **Windows 8.1 Enterprise x64 evaluation** (official
Japanese eval ISO, 4,023,949,312 bytes, `IR3_CENA_X64FREE_JA-JP_DV9`): Setup
reaches "インストールするドライバーの選択" with an empty list and the same
media-driver dialog. v64's own preset explains it: Windows 8.1 is verified
*"from an existing image; installing from the CD in v86 is not verified"*
(`src/app/guest_presets.js`). So CD installation is an upstream v64 gap, not a
WebMachine disk-backend gap. A Windows guest needs a preinstalled disk image
(or an install produced by another hypervisor) before v64 can boot it.

The disk is not the problem, and neither is the driver. Inside WinPE,
Shift+F10 -> `diskpart` reports the 24 GiB IDB disk as `v86 ATA HD`, Type SATA,
Online, location `PCIROOT(0)#PCI(1F02)#ATA(C00T00L00)`; a second run can
`clean`, `create partition primary`, `format fs=ntfs quick`, `active` and
`assign` it (Volume 1, 39 GB NTFS, Healthy). **Setup's own UI still lists no
disks** after that, and after a 40 GiB disk, a valid MBR, and an explicit
Rescan. So Windows' storage stack binds and the disk is fully usable from
WinPE; Setup's disk-selection UI/enumeration is what fails under v64.

A valid MBR alone does not change it, and neither does a formatted NTFS
volume. The tiny10 23H2 x64 build (NTDEV, 3.58 GB, `TINY10_23H2_X64`) reaches
the same empty "Select the driver to install" screen. nano11 25H2
(2.29 GB, stripped Win11) does not get past the Windows logo in 15 minutes
with BIOS, 2 or 4 GiB RAM, or 1–2 CPUs, and the page crashes under the OVMF
UEFI path (which itself boots Alpine correctly). So nano11 never reaches
Setup, and an unattended TPM/Secure Boot bypass cannot be applied to it today.
tiny10's root `autounattend.xml` only sets OOBE/product-key/compact behaviour;
it has no `DiskConfiguration`, which is why Setup still asks for a disk.

### Boot matrix (2026-11-29)

| Media | Firmware / machine | Result | Label |
| --- | --- | --- | --- |
| Win10 22H2 x64 | BIOS, i440fx IDE, `IdbDisk` 24 GiB | Setup UI, empty disk list; `diskpart` partitions/formats | Verified |
| Win10 22H2 x64 | BIOS, q35 AHCI `8086:2922`, `IdbDisk` | same empty list | Verified |
| Win10 22H2 x64 | BIOS, memory disk 4 GiB | same empty list | Verified |
| Win10 22H2 x64 | BIOS, 40 GiB disk, valid MBR | same empty list | Verified |
| Win10 22H2 x64 | BIOS, formatted NTFS volume present | same empty list | Verified |
| Win8.1 eval x64 | BIOS, i440fx IDE and q35 AHCI | Setup UI, empty list ("インストールするドライバーの選択") | Verified |
| tiny10 23H2 x64 | BIOS | Setup UI, empty list; no `DiskConfiguration` in its answer file | Verified |
| nano11 25H2 | BIOS, 2/4 GiB, 1–2 CPUs | hangs at the Windows logo, no Setup | Verified |
| nano11 25H2 | OVMF UEFI (only `/windows.html?uefi=1` honours it) | tab crashes, so OVMF ran; Alpine-on-OVMF is only reported in `fc32c86`, not gated | Verified (crash) / Reported (Alpine) |
| Windows 11-class media, TPM/Secure Boot path | OVMF UEFI, 2 CPUs, TPM | unattended bypass | Open — in flight on `feat/v64-tpm`, no result reported |

The verified rows are reproduced by `116910f`, `9d17c10`, `438c170`,
`8117da8` and `b30f7bf`; the raw Playwright PNGs are gitignored under
`test-results/`.

### Readable-media rebuild (2026-11-29): media fixed, Setup stops on the key

`media/build-readable-iso.py` rebuilt tiny10 23H2 as ISO9660 level 2 + Joliet 3
(same volume label, BIOS `etfsboot.com` and UEFI `efisys.bin` El Torito entries)
because the staged repack is UDF-only and WinPE has no UDF service. With the
rebuilt image (`/home/agent/assets/tiny10-readable.iso`, 3,835,396,096 bytes,
SHA-256 `14efc4e7…`, `install.esd` byte-identical to the source) WinPE lists and
opens the payload:

```
X:\Sources> dir D:\sources\install.esd
11/29/2026  01:46 AM     3,135,611,742 install.esd
```

Setup reads it (`Source image file 'D:\Sources\install.esd' has 1 sub-image(s)`)
and then stops at "Select the operating system you want to install — No images
are available": the answer file's Home key makes Setup constrain on
`EditionID=Core`, while the ESD's only image is `EnterpriseS`. So the production
blocker moved from the medium to the answer-file product key. Method,
screenshots, log excerpts and timings: [`media/`](media/README.md).

**Follow-up the same day: the key fix works and Setup installs until the host
store disappears.** Reading the ESD's WIM XML gave the exact image (index 1,
`EnterpriseS`, "Windows 10 Enterprise LTSC 2021", 10.0.19044.3324); switching
the key to the EnterpriseS KMS client key `M7XTQ-FN8P6-TTKYV-9D4CC-J462D`
removed the "No images" stop. Setup then selected the image, logged
`Disk 0 has the necessary driver support` and `User selected clean install
option`, created and formatted `C:`, completed **Copying Windows files**, and
took **Getting files ready for installation** to 43 / 55 / 66 / 73 / 78 / 91 /
**97%** over about two hours. The 40 GiB `IdbDisk` grew to 4.2 GB. At 13:28 the
host-side IndexedDB origin directory was unlinked and progress stopped at 97%;
Chromium kept the guest alive at ~4.1 GB RSS but wrote nothing more. No reboot,
first boot or OOBE happened. The apply rate was 0.4–1.1 points/minute, so the
copy phase alone needs well over two hours even with a stable store. The next
blocker is host-side persistence (use `--unlimited-storage`/OPFS or a memory
disk for a copy-phase proof), not the media, the image or the disk driver.

### SDK options behind these runs

Commits `b30f7bf`, `fc32c86` and `01fa6e7` extended `V64BootSpec` for this work;
ADR-0007 records the decision.

| Option | Behaviour | Label |
| --- | --- | --- |
| `firmware: "uefi"` | OVMF (`ovmf-code.fd` + `ovmf-vars.fd`), forces q35 + ACPI; vars are a writable `SyncBuffer` so NVRAM writes work | Used by `/windows.html?uefi=1` (the nano11 crash path); **no working gate** — `/v64.html` ignores `?uefi=1`, so the "OVMF" Alpine test runs SeaBIOS. Open |
| `cpus: 1–8` | accepted; `> 1` forces ACPI; `capabilities.cpus`/`smp` report it | Verified at 1 CPU (gated). 2 vCPUs on the installed Windows disk start both APs (APIC 0/1, IPIs) but run interpreted and reached no sign-in in 62.6 min (`smp/`); 2+ cores still stall the Alpine ISOLINUX ISO. Open |
| `acpi: true` | i440fx or q35 ACPI tables | Verified |
| `disk.backend: "idb"` | sparse IndexedDB write-back `hda`, 1–65536 MiB | Verified (reload) |
| memoryMiB > 2048 | passed as `extended_memory_size`; wasm32 memory stays ≤2048 MiB | Implemented (`01fa6e7`); a 4 GiB nano11 run still crashed the tab, cause Open |
| guest network, USB, TPM, Secure Boot | not exposed | Open |

Lab URLs: `/windows.html?iso=/nano11.iso&mem=4096&cpus=2&uefi=1&disk=40960`,
and `/v64.html?disk=64&acpi=1` (the gate also passes `uefi=1`, which that page
ignores — see below). The dev server serves `/win10.iso`, `/win81.iso`,
`/tiny10.iso` and `/nano11.iso` from `/home/agent/assets/`
(`apps/web/vite.config.ts`, `WM_*_ISO` overrides); none is in `public/`.

The gate's canvas evidence is written to
`test-results/.../windows-setup.png` (Playwright output, gitignored). The
language screen is also what `/tmp/opencode/win10-u0.png` showed during the
manual runs; that path is scratch, not part of the repository.

## Reproduce

Prerequisites: Node >= 24, `pnpm`, and Playwright's Chromium. The v64 build,
BIOS and the demo staging are required first:

```sh
pnpm install
pnpm setup:v64        # clone/build pinned v64, fetch the Alpine ISO (gitignored)
pnpm setup:v64-demo   # stage libv86.js, v86.wasm, BIOS into apps/web/public/v64
```

The staging scripts copy `seabios.bin` and `vgabios.bin` only; they do **not**
copy `ovmf-code.fd`/`ovmf-vars.fd` from the pinned v64 tree. The OVMF files in
`apps/web/public/v64/bios/` were placed by hand, and the UEFI test skips when
they are missing, so `firmware: "uefi"` is not reproducible from a clean
checkout yet (see "Next experiments"). Everything else here is BIOS-only.
Note also that `/v64.html` ignores `?uefi=1`: `apps/web/src/v64-demo.ts` never
sets a `firmware` key, so that page's "OVMF" test boots SeaBIOS. Only
`/windows.html?uefi=1` actually selects OVMF.

Place the Windows ISO at `/home/agent/assets/win10-22h2.iso` (or point
`WM_WIN10_ISO` at it). A dev/preview middleware in `apps/web/vite.config.ts`
serves that file at `/win10.iso` with HTTP Range support; it is deliberately
not in `public/`, because a production build would copy the 6 GB image into
`dist`. `WM_WIN81_ISO`, `WM_TINY10_ISO` and `WM_NANO11_ISO` do the same for
`/win81.iso`, `/tiny10.iso` and `/nano11.iso`.

Then:

```sh
pnpm dev
# open http://127.0.0.1:5173/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=win10-hda
# q35:   ...&machine=q35        UEFI:  ...&uefi=1      CPUs: ...&cpus=2
# media: ...&iso=/win81.iso | /tiny10.iso | /nano11.iso
```

Wait for the header to report `running`, then several minutes for Setup to
draw. Take the canvas screenshot from the page's DevTools console:

```js
copy(document.querySelector("#screen_container canvas").toDataURL("image/png"))
```

Paste the clipboard into a file, or run the automated gate, which decodes and
writes the PNG itself:

```sh
WM_WIN10=1 pnpm exec playwright test --project=chromium tests/browser/windows-setup.spec.ts
```

The test starts (or reuses) the Vite dev server on port 4173, waits up to
300 s for `window.machine.state === "running"`, then polls the canvas data URL
for up to 10 minutes until it exceeds 45,000 characters. It asserts the
machine is still running, `capabilities.cpus === 1`,
`capabilities.persistence` is exactly `["idb-disk"]`, the canvas is 1024x768
with more than 1,000 lit pixels and at least two colours, and the saved
evidence is a real PNG. Without `WM_WIN10=1` (or without the ISO) the test
skips immediately and the default `pnpm test:browser` suite is unaffected.

`WM_WIN10_ISO` selects a different local image for both the middleware and
the test's skip check. The lab page works in dev and preview; a production
build also emits `windows.html`.

## Unattended attempt (2026-11-29): answer file accepted, disk still invisible

`/unattend` was tested end to end on the same lab (q35/AHCI, 40 GiB `IdbDisk`):
WinPE `Shift+F10` console, `diskpart` clean/create/format/active/assign to
`C:` (NTFS 39 GB, active), answer file deployed by base64 + a VBScript decoder
(stripped WinPE has no `certutil`) and `X:\sources\setup.exe
/unattend:C:\unattend.xml`.

Setup now **accepts** the file: validation passes, the language page is
skipped, the windowsPE settings are applied and its engine logs
`DetermineDeviceSupport:Disk 0 has the necessary driver support` plus
`GatherDiskInfo_ThreadFunc:Successfully reenumerated disks...`. It then parses
`DiskConfiguration` but never applies it (`ApplyUnattend` 0 times) and stops on
the driver page with "A media driver your computer needs is missing". The
measured blocker is the media: both ISOs are UDF-only repacks with a stub
ISO9660 tree, and both WinPE images lack the UDF service, so `D:\sources` is
unreadable (`dir D:\sources` → File Not Found; the CD mounts as ISO9660).
Because the earlier "Setup lists no disks" observations used this same
unreadable media, that conclusion is not established by the empty page — in
this run the engine sees Disk 0.

Answer-file gotchas measured on the way: the list elements are
`CreatePartition`/`ModifyPartition` (singular; `Partition` fails SMI with
`0x80220001 "Setting is not defined in this component"`), `UserData` needs a
real `<ProductKey>`, and the emulated console drops the first character of a
line typed right after Enter. The research §4 measurement was taken in the
same WinPE: the AHCI function is `Started` on `mshdc.inf` (msahci), the
`v86 ATA HD` disk is `Started` on `disk.inf`, no device has a problem code,
and `storahci` is simply not bound. Method, screenshots, timings and the full
text are in [`unattended/`](unattended/README.md).

## Honest limits

- **Two vCPUs work with the opt-in multicore JIT, one run measured.**
  `V64Machine` accepts `cpus: 1–8` and forces ACPI above 1. On 2026-11-30 the
  installed disk was first booted with `?cpus=2` without the JIT (`smp/`): both
  APs were live and exchanging IPIs but v64 ran the cooperative interpreter,
  and no sign-in appeared in 62.6 min. `V64BootSpec.smpJit` (v64's
  `experimental_smp_jit`) is now exposed and `?smpjit=1` selects it; the same
  disk then reached the lock screen at 6.4–7.1 min, the `wm` desktop at
  **16.3 min**, reported `NUMBER_OF_PROCESSORS=2` and `wmic cpu` 2 cores /
  2 logical processors, and kept the e1000/Wisp NIC and real HTTP
  (`smp/results/2026-11-30T02-27-48Z-win-smp-jit-2cpu.json`). So a 2-vCPU
  Windows desktop is measured with the JIT, about 1.3× the 1-CPU time. This is
  one profile and one run; upstream still calls the multicore JIT experimental,
  and `parallel: true` vCPU workers are not measured. The committed Win10 gate
  still uses `cpus: 1`; the 2-vCPU path needs the staged profile and is not in
  CI.
- **No installation proof.** The gate ends at the Setup language screen.
  Setup never lists the disk; only WinPE's `diskpart` has partitioned,
  formatted and assigned it. We have not copied WIM images, rebooted into
  Windows or measured an install. Do not read "Setup UI" as "Windows runs",
  and do not read "diskpart formatted it" as "Setup would accept it".
- **Slow.** Reaching the language screen takes minutes; the following screens
  take minutes each. A real install would be hours of emulated CPU time and is
  untested.
- **Sparse 24 GiB IDB disk.** Only written 1 MiB chunks are stored; unwritten
  ranges read as zeroes. Writes commit per chunk (`flush` is a no-op) and are
  serialized. IndexedDB quota/eviction and "clear site data" can destroy the
  disk. Whole-image snapshots (`get_buffer`) are refused above 256 MiB, so
  this disk cannot be snapshotted.
- **No guest network.** The emulator attaches `net_device: none` and
  `capabilities.network` is `[]`. Setup has no NIC, so no updates, driver
  downloads or activation checks; a network-dependent install path cannot
  work.
- **Fixed display.** 1024x768 bochs VGA, no runtime resize. The SDK capability
  string remains `text-vga` even though Setup renders graphics.
- **No audio, USB, GPU or input beyond PS/2.** Keyboard input is scancodes
  sent to the VGA console; `exec`/serial login do not apply to the Windows
  installer.
- **ISO streaming needs Range support.** The 6.14 GB image is fetched with
  HTTP Range requests by the dev server; a server that ignores `Range` is not
  a supported path.
- **Boot prompt handling.** With a hard disk attached, the DVD waits at
  "Press any key to boot from CD"; the SDK sends one Enter on the serial port
  once to continue. That is the only scripted interaction.

## Asset provenance and git

Every image below is Microsoft (or NTDEV-derived) copyright material, is stored
outside the repository under `/home/agent/assets/`, and is never committed.
SHA-256 values were computed locally on 2026-11-29.

| File | Media | Bytes | SHA-256 | Served as |
| --- | --- | ---: | --- | --- |
| `win10-22h2.iso` | Win10 22H2 x64, en-US, `CCCOMA_X64FRE_EN-US_DV9` | 6,140,975,104 | `a6f470ca6d331eb353b815c043e327a347f594f37ff525f17764738fe812852e` | `/win10.iso` |
| `win81-eval-ja.iso` | Win8.1 Enterprise eval x64, ja-JP, `IR3_CENA_X64FREE_JA-JP_DV9` | 4,023,949,312 | `28edc5c4ae49b8ede389224826b1b46c63c9fcab0aedf5402ba7d81978add42f` | `/win81.iso` |
| `tiny10-x64-23h2.iso` | tiny10 23H2 x64 (NTDEV) | 3,839,819,776 | `a11116c0645d892d6a5a7c585ecc1fa13aa66f8c7cc6b03bf1f27bd16860cc35` | `/tiny10.iso` |
| `tiny10-readable.iso` | rebuilt tiny10 (ISO9660 level 2 + Joliet, no UDF), generated by `media/build-readable-iso.py` | 3,835,396,096 | `14efc4e76eca0a29ad21928edd6c927401a07da65e5795cae5328dfb0d830df4` | `WM_TINY10_ISO` |
| `nano11-25h2.iso` | nano11 25H2 (stripped Win11) | 2,463,565,824 | `a1e0614372768cbe2d24de74b78a4a97bc1017ea5080dfed1d2125e4a527eb1a` | `/nano11.iso` |

The nano11 hash matches its published checksum; the others are recorded so a
rerun can detect a different copy. `apps/web/vite.config.ts` resolves each ISO
through a `WM_*_ISO` override with these paths as defaults.

- v64 and its BIOS/VGA BIOS: pinned build described in
  `experiments/v64/README.md` (commit `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`),
  staged under `apps/web/public/v64/`.
- Generated v64 artifacts and the Alpine ISO are gitignored
  (`apps/web/public/v64/`, `experiments/v64/.cache/`).
- `apps/web/public/*.iso` is gitignored as a guard; the images live outside the
  repository and are never committed.

## Work in flight (placeholders — no results yet)

Two parallel workstreams were running when this file was updated on 2026-11-29.
Nothing below is a result; do not cite it as one.

- **Unattended install** — branch `feat/windows-unattended`, worktree
  `/home/agent/.t3/worktrees/webmachine/t3-194a7e2d-5ac8b93027ef9502`. It has
  an untracked `experiments/windows/unattended/` (no commits, no reported
  outcome at the time of writing). Expected to try `autounattend.xml` with a
  `DiskConfiguration`/`/unattend` path so Setup partitions without its disk
  list.
- **nano11 / TPM boot matrix** — branch `feat/v64-tpm`, worktree
  `/home/agent/.t3/worktrees/webmachine/t3-37f8ad08-cd62e1a7bcbc86ee`. No
  commits beyond `main` and no reported outcome. It targets the Windows 11-era
  boot path (UEFI, 2 CPUs, TPM, Secure Boot bypass) that nano11 currently fails.

Replace these bullets with measured rows (and a committed result file) when
those workstreams report.

## Next experiments

Ordered by cost and by what each one can actually disprove.

1. **Unattended Setup with an `EnterpriseS` key** — done 2026-11-29 and it
   worked: Setup selected the image and applied until 97% of "Getting files
   ready for installation". The next experiment is now host-side persistence:
   rerun with `--unlimited-storage` (or OPFS/a memory disk) and enough host free
   space, then let the apply finish and capture first boot. See
   `media/README.md` "EnterpriseS key run".
2. **Read Setup's own logs from WinPE** (cheap, no code). At the empty disk
   screen: Shift+F10, then
   `findstr /i "ahci storahci disk pci" X:\Windows\Panther\setupact.log | more`
   and the same over `X:\Windows\Panther\setupapi.dev.log`; also
   `pnputil /enum-devices /connected`. This separates "device failed to start
   (problem code)" from "device healthy, UI enumeration broken" — the missing
   measurement in `docs/research/windows-disk-enumeration.md` §4.
2. **Unattended Setup with `DiskConfiguration`** — superseded by the readable
   media result above: the answer file is accepted and the media now reads, so
   the remaining variable is the product-key edition.
3. **USB mass storage as the target** (SDK work). v64 already has UHCI/EHCI/
   xHCI plus a BOT/SCSI disk and upstream verifies inbox `usbstor` in an
   installed Win8.1; `V64BootSpec` has no `usb` option yet. This tests whether
   the failure is specific to the IDE/AHCI device path. Caveat: a Windows
   installed on USB needs `storahci` enabled before it can boot from AHCI.
4. **Preinstalled image** (the only upstream-verified path). Install elsewhere
   (QEMU/KVM), import as VHD/QCOW2 through v64's disk import, back it with
   `IdbDisk`. Blocked on a user-supplied licensed image, not on code.
5. **nano11 UEFI crash triage.** Capture the page error and console before the
   tab dies, and retest at 2 GiB vs 4 GiB now that `extended_memory_size` is
   used above 2 GiB (`01fa6e7`). Treat any Windows 11 result as separate from
   the Win10/8.1 finding.
6. **Make UEFI reproducible and gated.** Stage OVMF in `scripts/fetch-v64.mjs`
   and `scripts/prepare-v64-demo.mjs` (they copy `seabios.bin` and
   `vgabios.bin` only), then fix the gate: `/v64.html` ignores `?uefi=1`
   because `apps/web/src/v64-demo.ts` never sets `firmware`, and
   `V64Capabilities` has no firmware field to assert. The currently green
   "boots Alpine through OVMF UEFI" test therefore proves SeaBIOS + disk + ACPI.
   Until this lands, no UEFI claim beyond "OVMF ran for nano11" is supported.
7. **Repeat the 2-vCPU JIT boot and cover the gaps.** `V64BootSpec.smpJit`
   (`experimental_smp_jit`) is exposed and a 2-vCPU `wm` desktop is measured at
   16.3 min with 2 cores / 2 logical processors and working NIC/HTTP (`smp/`).
   Still open: a second run for stability, the Task Manager Performance view
   (the stripped image's Task Manager would not leave “few details”), an
   elevated evidence script (`smp.cmd` cannot write `C:\wm-smp.txt` as `wm`),
   and `parallel: true` vCPU workers, which also need the cross-origin-isolated
   worker path. No automated gate boots this profile, so none of it is in CI.

Not planned here: claiming an install from Setup's UI, TPM/Secure Boot support
before the in-flight work reports, or any performance number from a single-core
emulated Windows.

## Files

| Path | Purpose |
| --- | --- |
| `apps/web/windows.html` | Lab page: header, VGA canvas, serial log |
| `apps/web/src/windows-demo.ts` | Boots `V64Machine` from the query string |
| `packages/v64/src/idb-disk.ts` | Sparse write-back IDE disk over IndexedDB |
| `packages/v64/src/machine.ts` | `V64BootSpec` normalisation, OVMF, CPUs, memory |
| `tests/browser/windows-setup.spec.ts` | Opt-in gate (`WM_WIN10=1`) |
| `tests/browser/v64-demo.spec.ts` | Alpine gates; its OVMF-labelled test does not enable UEFI |
| `docs/research/windows-disk-enumeration.md` | Failure analysis, workarounds |
| `docs/decisions/0007-v64-persistent-disk.md` | Disk/firmware decision record |
| `experiments/windows/media/build-readable-iso.py` | UDF → ISO9660+Joliet rebuild with El Torito preservation |
| `experiments/windows/media/README.md` | Rebuild method, structural verification, WinPE proof, edition blocker |
| `experiments/windows/media/results/` | Readable-media screenshots and the machine-readable result |
| `experiments/windows/smp/README.md` | 2-vCPU boot on the installed disk: method, timings, cause, evidence |
| `experiments/windows/smp/smp.cmd` | guest-side CPU/desktop/NIC probe (run from a `wm` console) |
