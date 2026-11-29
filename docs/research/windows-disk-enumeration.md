# Research: Windows Setup's empty disk list on v64 (IDE and AHCI)

Date: 2026-11-29 · Research only; no code changed.

Reproduction and failure context are in `experiments/windows/README.md`,
ADR-0007 (`docs/decisions/0007-v64-persistent-disk.md`) and `STATUS.md`:
Windows 10 x64 22H2 and Windows 8.1 Enterprise x64 eval Setup both reach the
disk/driver screen with an empty list ("media driver … is missing") on
i440fx+IDE (ArrayBuffer or `IdbDisk`), q35+AHCI, a plain memory disk, and a
disk pre-partitioned with a valid DOS MBR. The v64 tree itself is not cached
locally (only its built artifacts under `apps/web/public/v64/`); the pinned
upstream tree was inspected on GitHub at commit
`bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (the pin in
`scripts/fetch-v64.mjs`).

Evidence labels: **[V]** verified directly (source read or offline check
performed here), **[R]** reported/verified by upstream v64 docs or tests,
**[U]** unclear/unverified.

## 1. How v64 presents IDE and AHCI to the guest

### IDE (i440fx) — [V] from `src/ide.js` at the pinned commit

- PCI function `8086:7010` (Intel 82371SB PIIX3 IDE), class `01:01:00`,
  prog_if `0x80` ("ISA Compatibility mode-only controller, supports bus
  mastering"), subsystem `1043:82D4` (or QEMU's `1AF4:1100` with
  `qemu_compatible: true`). BARs 0–3 decode the legacy task-file ports
  (`0x1F0/0x3F6`, `0x170/0x376`) only when a channel exists; BAR4 is the
  16-byte bus-master register block. Interrupt pin INTA, interrupt line 0
  (fixed IRQs 14/15 in compatibility mode).
- The PCI slot differs by layout: `pci_functions(cpu.platform).ide`
  (`src/platform.js`); the QEMU-compatible layout puts it at `00:01.1`
  ([R] `docs/uefi.md` "The machines → i440FX"). Slot identity does not
  affect INF matching, only `_PRT` coverage, which exists (below).
- ATA/ATAPI device semantics (IDENTIFY, LBA28/LBA48, task file, PIO/DMA,
  error and media state) are shared with AHCI through `IDEInterface`
  ([R] `docs/sata.md`, `docs/ahci.md`).

### AHCI (q35) — [R/V] from `docs/ahci.md`, `docs/sata.md`, `docs/q35.md`

- Function `00:1f.2`, `8086:2922`, class `01:06:01`, BAR5 = ABAR (4 KiB),
  exactly the ICH9 AHCI identity Windows expects. MSI capability at `0x80`
  (single vector, 64-bit address); INTA → D31IR → PIRQA → GSI 16 in APIC
  mode. CAP: NP=5 (6 ports), NCS=31 (32 slots), ISS=Gen1, SNCQ, S64A, SALP,
  PSC/SSC, SAM; GHC.AE read-only 1; PI=0x3F; VS=1.0. [R]
- SATA layer ([R] `docs/sata.md`): `hda`/`hdb`/`cdrom` fixed on ports 0/1/2;
  port 2 always an ATAPI CD drive; device signatures `0x00000101` (ATA) and
  `0xEB140101` (ATAPI) delivered in the initial D2H FIS; NCQ depth 32 with
  the NCQ error log; LBA48 implemented and tested beyond 2^32 sectors
  (`tests/devices/ide_large_disk.js`, 3 TiB); hot plug as link events.
  IDENTIFY for SATA builds words 49/53/64/75/76/80/84/87/93 specifically
  for a SATA connection (word 49 DMA support was fixed because libata
  configured PIO without it). CHECK POWER MODE is **not** implemented
  (ABRT).

### ACPI — [R] `docs/acpi.md`, `docs/q35.md`

- v86 generates its own tables via fw_cfg (`etc/table-loader`), installed by
  SeaBIOS. i440fx DSDT: PCI root bridge `_CRS`, link devices LNKA–LNKD, a
  `_PRT` for 32 slots × 4 pins, `Processor()` per core, `_S3/_S4/_S5`. No
  per-storage-device nodes (Windows enumerates PCI itself, as on real
  hardware).
- q35 DSDT: `PNP0A08`/`PNP0A03` root, **both** `_PRT`s (link-based `PRTP`
  in PIC mode, GSI-based `PRTA` with GSIs 16–23 in APIC mode), `_PIC`,
  `_OSC` as in QEMU; MCFG/ECAM at `0xE0000000`.
- Known upstream limits ([R] `docs/acpi.md`): on i440fx, APIC-mode direct
  PIRQA–D → IOAPIC 16–19 routing is not modelled (PCI interrupts use ISA
  IRQs 10/11 in both modes); no SMBIOS; Windows S3/S4 not verified.

### Should inbox storahci/pciide bind? — [V] checked offline in this research

`sources/boot.wim` was extracted from the official media staged at
`/home/agent/assets/` (Win8.1 eval `IR3_CENA_X64FREE_JA-JP_DV9`, Win10 22H2)
and inspected with 7-Zip + `regipy`:

| Fact | Win8.1 eval | Win10 22H2 |
| --- | --- | --- |
| `mshdc.inf` matches `PCI\CC_010601` (class-only, covers `8086:2922`) | yes | yes |
| `mshdc.inf` matches `PCI\VEN_8086&DEV_7010` (PIIX3, `intelide_Inst`) | yes | yes |
| `storahci.sys`, `pciide.sys`, `atapi.sys` present in WinPE image | yes | yes |
| `storahci` / `pciide` / `atapi` `Start` value in the PE `SYSTEM` hive | 0 (boot) | 0 (boot) |

So the inbox drivers are present, boot-start, and class/ID-matched in the
exact WinPE images that fail. **INF matching is not the gap** — and
therefore loading `storahci.inf`/`pciide.inf` again through Setup's
"Load driver" dialog is unlikely to change anything ([V] inference from the
table above).

### What Setup needs beyond Linux — v64 status

| Requirement | v64 (pinned) | Label |
| --- | --- | --- |
| Standard PCI IDs/class codes | `8086:7010` CC_0101; `8086:2922` CC_010601 | V |
| MSI (single vector) | implemented (AHCI, MSI cap at 0x80) | R; storahci does not require MSI |
| MSI-X | not implemented (`msix_*` fields are placeholders) | R; not needed by storahci/pciide |
| ACPI `_PRT` in PIC and APIC mode | implemented on both machines | R |
| ACPI `_DSM` on storage | none | R; not present on real ICH9/QEMU DSDTs either |
| SATA signatures + initial D2H FIS | implemented, unit-tested | R |
| IDENTIFY DEVICE (SATA words) | implemented, word table documented | R |
| 48-bit LBA | implemented, tested at 3 TiB | R |
| ATAPI INQUIRY/medium sense | implemented (plus built-in ISO 9660/Joliet generator for CD images) | R |
| CHECK POWER MODE | ABRT | R; tolerated by Linux, effect on storahci **unclear** |
| storahci working at all in a full Windows | "Verified with … Windows 8.1 storahci" from an installed image (i440fx IDE and q35) | R |

The last row is the key upstream data point: the same AHCI device model
works with `storahci` in an installed Windows 8.1 ([R] `docs/ahci.md`
"Verified with"; `tests/x64/windows_boot.mjs` with `WIN_MACHINE=q35`). The
unexplained part is why Setup's WinPE environment shows zero disks —
including, apparently, no CD volume, since the driver list in the dialog is
also empty. Nothing in the upstream docs or issues explains this, so the
root cause remains **[U]**. Candidates that survive the evidence:
a device-start failure inside storahci/pciide (bad CM_PROB, not INF
matching), a WinPE-specific requirement (boot-critical driver loading order,
power management probing such as CHECK POWER MODE), or asynchronous-backend
completion timing — `docs/sata.md` documents that async disk backends only
complete between instruction batches, which already costs Windows' BIOS
phase ~180 s vs 19.5 s synchronous; whether storahci has similar timing
tolerances is **[U]**.

## 2. Upstream search for this exact symptom

- v64 issue tracker: searches for "windows setup" (0 hits) and
  "windows disk" (2 hits, both unrelated IR-tooling PRs #41/#54) — **no
  report of this symptom exists upstream**. https://github.com/speedyHKjournalist/v64/issues
- v64 Readme (pinned commit): "Windows 8.1 x64, booted from an installed
  image … installing it from its CD was not verified. Not verified: Windows
  Vista (its installation CD only starts), 7 and 10."
- `src/app/guest_presets.js` (pinned commit): the Windows 8.1 preset is
  `verified: true` with basis "tests/x64/windows_boot.mjs,
  docs/windows-nt.md (from an existing image; installing from the CD in
  v86 is not verified)"; the Vista/7/10 preset is `verified: false`
  ("Vista's installation CD only starts, 7 and 10 were never tried"); the
  Windows 11 preset is `verified: false` and only claims "its Setup under
  Secure Boot with Microsoft's keys (tests/uefi/windows_setup.mjs) …
  Windows 11 itself was never tried here".
- `tests/uefi/windows_setup.mjs` (pinned commit): boots a Windows 8.1 x64
  installer ISO through **OVMF** (q35, AHCI, ACPI, bochs VGA) to Setup's
  *first page* in ~60–90 s (also with Secure Boot + Microsoft keys, and
  with 4 GiB RAM) — but **attaches no hard disk and stops before disk
  enumeration**. So even the UEFI path's disk enumeration is untested
  upstream.
- `tests/x64/windows_boot.mjs` (pinned commit): installed-image harness
  (read-only overlay). Relevant options: `WIN_MACHINE=q35` ("a Windows
  installed on IDE may need its storahci driver enabled first" — the
  documented registry `Start`/`StartOverride` fix, `docs/ahci.md` links
  Microsoft's INACCESSIBLE_BOOT_DEVICE article), `WIN_USB` (UHCI/EHCI/xHCI
  controllers + HID tablet) and `WIN_USB_DISK` (a USB mass-storage stick
  with a FAT16 image, read from the guest via `USBDISK.TXT`/`USBCHECK.EXE`
  — i.e. inbox `usbstor` verified working in the installed Windows 8.1).
- Upstream copy/v86 issues: no report of modern-Windows Setup disk
  enumeration (upstream v86 never booted x64 Windows Setup). Closest,
  different symptoms: Win9x ATAPI CD breakage copy/v86#1556, Win2K Setup
  0x7B copy/v86#296, Win10 32-bit PE freeze copy/v86#807.
  https://github.com/copy/v86/issues?q=windows

Conclusion: this is a **known unverified area, not a known bug** — no
upstream issue, doc, or test covers Setup's disk list, and the only
Windows-verified configurations are (a) installed-image boot and (b) Setup
screen 1 under UEFI without a disk.

## 3. Workarounds

1. **Load driver dialog with inbox drivers** — Low value **[V]** (see §1:
   storahci/pciide are already boot-start and matched in the failing WinPE
   images; the dialog's list is built from volumes Setup can see, of which
   there appear to be none). SDK change: none needed to *try* it; the
   existing `WM_WIN10` gate can send scancodes.
2. **Load driver with third-party drivers (virtio-win `viostor`, WHQL)** —
   Realistic only with two additions: (a) a virtio-blk PCI device on the PC
   machine — v64 has virtio 9p/console/balloon and *custom* virtio devices
   (`WIN_PCIE_DEVICE` uses a custom device id; the Readme's "custom virtio
   devices" path), but **no public virtio-blk on x86 PC** **[R]**; (b) the
   driver files reachable from Setup — v64 exposes exactly one `cdrom`,
   and a raw ISO on `hdb` is not mountable by Windows as a volume, so the
   driver medium would have to be USB (see 3) or a slipstreamed ISO
   (modifying the media, out of scope for "unmodified official ISO"). The
   install would then permanently depend on `viostor`. Medium–heavy effort;
   **[U]** outcome.
3. **USB mass storage** — v64's pinned build already implements UHCI/EHCI/
   xHCI plus a BOT/SCSI USB disk (`usb: { controller, mass_storage }`), and
   inbox `usbstor` binding is verified in Windows 8.1 upstream
   (`tests/x64/windows_boot.mjs` `WIN_USB_DISK`; the device plan's U2
   acceptance) **[R]**. Two uses: expose the *driver files* to the Load
   driver dialog, or expose the *target disk itself* — if the Setup failure
   is specific to the IDE/AHCI device path, a USB disk should appear in the
   list. SDK change: add a `usb` option to `V64BootSpec`
   (`packages/v64/src/machine.ts`) and pass it through; the image backend
   accepts buffer objects with the `get/set` contract, so `IdbDisk` is a
   plausible backing **[U]** — note an async IndexedDB backend will be slow
   (see the timing note in §1). Caveat **[R]**: a Windows installed onto a
   USB disk makes `usbstor` boot-critical and will not boot from AHCI
   without enabling `storahci` first (the `docs/ahci.md` registry fix).
4. **Prebuilt installed image** (install elsewhere, e.g. QEMU/KVM, boot in
   v64) — the only **Verified [R]** path to a running Windows guest today;
   it is exactly what upstream's preset means by "from an existing image"
   (their `retro-gaming-site/windows8.img` is this). v64 imports
   QCOW2/VHD/VDI/VMDK/VHDX/OVA and writes back through browser disks; our
   `IdbDisk` already provides the >4 GiB persistent target (ADR-0007). Blocker:
   no licensed Windows image may live in the repository (`STATUS.md`), so
   the image is user-supplied. Also requires `acpi: true` (already set) and
   the storahci/IDE Start dance if the image was installed on the other
   controller type **[R]**.
5. **UEFI (OVMF) instead of SeaBIOS for Setup** — upstream verifies Setup
   screen 1 under OVMF+q35+AHCI in ~60–90 s (vs our 3–5 min through
   SeaBIOS) but never with a disk attached **[R]**. Attaching the disk is a
   cheap, untested variant that removes SeaBIOS/SMM timing from the
   picture. SDK change: expose `firmware: { type: "uefi", … }` in
   `V64BootSpec` and stage `bios/ovmf-code.fd`/`ovmf-vars.fd` (and the
   Secure Boot variants) in `scripts/fetch-v64.mjs`/`setup:v64-demo`
   (currently only `seabios.bin`/`vgabios.bin` are staged).

## 4. Recommendation

- **Verified [R]**: booting Windows in v64 today requires a preinstalled
  image (upstream's own verified configuration); treat in-browser
  *installation* from an official ISO as an open problem, not a regression
  of our disk backend.
- **Verified [V]**: the inbox `storahci`/`pciide` INFs match v64's exact
  PCI identities and are boot-start in the failing WinPE images — so
  "missing driver" is a misnomer; the failure is at the device/driver or
  environment level, upstream has never tested it, and no workaround short
  of a different storage bus is proven.
- **Unclear [U]**: the actual device state inside Setup's WinPE (did
  storahci bind? what problem code does the disk device have?). This is the
  missing measurement, and it is cheap to take.

**Single best next experiment.** In the existing Win10 22H2 Setup run
(`WM_WIN10=1` gate, q35 + AHCI + `IdbDisk`; no SDK change needed): at the
empty disk screen send **Shift+F10**, then in the WinPE command prompt run
`diskpart` → `list disk`, `pnputil /enum-devices /connected`, and
`findstr /i "ahci storahci disk pci" X:\Windows\Panther\setupact.log`
(into `more` for paging), capturing the canvas after each command. This
distinguishes "controller not bound / no device object" from "disk device
present but failed to start (CM_PROB)" from "devices fine, Setup's
enumeration broken", and the answer directly picks between the USB-storage
workaround (§3.3) and an upstream bug report to v64. Runner-up: the UEFI
variant of the same run (§3.5), which needs the firmware staging first.

### Sources

- Pinned v64 tree (`bc033e2…`): `src/ide.js`, `src/app/guest_presets.js`,
  `docs/ahci.md`, `docs/sata.md`, `docs/acpi.md`, `docs/q35.md`,
  `docs/uefi.md`, `docs/plan/modern-pc-devices-plan.md`,
  `tests/x64/windows_boot.mjs`, `tests/uefi/windows_setup.mjs`, `Readme.md`
  (https://github.com/speedyHKjournalist/v64/tree/bc033e209fe7add85f6f66a0b29d8c23ea896eeb)
- v64 issues: https://github.com/speedyHKjournalist/v64/issues (searched
  "windows setup", "windows disk")
- copy/v86 issues #296, #807, #1556: https://github.com/copy/v86/issues
- Offline checks (this research, scratch in `/tmp/opencode`): Win8.1 eval and
  Win10 22H2 `sources/boot.wim` → `mshdc.inf` hardware-ID sections and the
  PE `SYSTEM` hive service `Start` values (`7zz` 25.01, `pycdlib`,
  `regipy`).
- Local: `experiments/windows/README.md`, `docs/decisions/0007-v64-persistent-disk.md`,
  `STATUS.md`, `scripts/fetch-v64.mjs`, `packages/v64/src/machine.ts`.
