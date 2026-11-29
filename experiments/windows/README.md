# Windows 10 x64 Setup on v64

Can the pinned v64 emulator boot an unmodified Windows 10 x64 installation ISO
to the real Windows Setup UI inside headless Chromium, using only browser
storage as the target disk? This directory documents that experiment and the
opt-in gate that checks it. It is **not** a claim that Windows installs or
boots.

## Proven result (2026-11-28)

With the ISO attached as a CD-ROM and a 24 GiB sparse IndexedDB disk as
`hda`, v64 boots the DVD through SeaBIOS, Windows Setup loads, and the
1024x768 bochs-VGA canvas shows the genuine **Windows Setup language screen**
(Install language: English (United States), Time and currency format: English
(United States), Keyboard: US, `Next`). Pressing `Next` reaches the
"Install now" screen. Nothing beyond that was attempted.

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
"media driver … is missing" dialog. The backend is therefore not the cause;
Win10's storage stack does not bind to this emulated controller (v64's verified
Windows target is 8.1 x64, not 10). The next tests are Windows 8.1 media or
loading an inbox storage driver through the dialog; installing Win10 is not
claimed.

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

Place the Windows ISO at `/home/agent/assets/win10-22h2.iso` (or point
`WM_WIN10_ISO` at it). A dev/preview middleware in `apps/web/vite.config.ts`
serves that file at `/win10.iso` with HTTP Range support; it is deliberately
not in `public/`, because a production build would copy the 6 GB image into
`dist`.

Then:

```sh
pnpm dev
# open http://127.0.0.1:5173/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=win10-hda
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

- **One CPU, no SMP.** `V64Machine` rejects `cpus !== 1`; the SDK notes that
  2+ cores stall the ISO boot path. Windows Setup therefore runs on a single
  emulated core and every step is slow.
- **No installation proof.** The gate ends at the Setup language screen. We
  have not partitioned the disk, copied WIM images, rebooted into Windows, or
  measured an install. Do not read "Setup UI" as "Windows runs".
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

- Windows ISO: official Windows 10 22H2 x64, English (United States), volume
  label `CCCOMA_X64FRE_EN-US_DV9`, 6,140,975,104 bytes. Local copy:
  `/home/agent/assets/win10-22h2.iso`; served at `/win10.iso` by the
  dev/preview middleware. The image is Microsoft copyright material and is not
  redistributed here.
- v64 and its BIOS/VGA BIOS: pinned build described in
  `experiments/v64/README.md` (commit `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`),
  staged under `apps/web/public/v64/`.
- Generated v64 artifacts and the Alpine ISO are gitignored
  (`apps/web/public/v64/`, `experiments/v64/.cache/`).
- `apps/web/public/*.iso` is gitignored as a guard; the image lives outside
  the repository and is never committed.

## Files

| Path | Purpose |
| --- | --- |
| `apps/web/windows.html` | Lab page: header, VGA canvas, serial log |
| `apps/web/src/windows-demo.ts` | Boots `V64Machine` from the query string |
| `packages/v64/src/idb-disk.ts` | Sparse write-back IDE disk over IndexedDB |
| `tests/browser/windows-setup.spec.ts` | Opt-in gate (`WM_WIN10=1`) |
