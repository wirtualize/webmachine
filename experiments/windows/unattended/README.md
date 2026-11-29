# Unattended Windows Setup on v64

Goal: make Windows Setup install to the emulated disk **without** its disk UI,
because that UI lists no disks under v64 while WinPE `diskpart` sees and
formats the same disk. This directory holds the answer file, the WinPE
deployment method and the measured result.

**Result (2026-11-29): not installed.** The answer file is now accepted by
Setup (validation passes, the language UI is skipped) and Setup's engine logs
Disk 0 as supported, but the installation media is unreadable to WinPE, so
`DiskConfiguration` is never applied and Setup falls back to the "Select the
driver to install" page. The blocker is the medium, not storage enumeration;
details below.

## Run configuration

| Field | Value |
| --- | --- |
| Page | `http://127.0.0.1:4173/windows.html?machine=q35&disk=40960&mem=2048&iso=/tiny10.iso&diskname=tiny10-ua-40g` |
| Later media | `...&iso=/win10.iso` (official Windows 10 22H2 x64) |
| Machine | v64 pinned build, q35 + AHCI (`8086:2922`), ACPI, 1 CPU, 2048 MiB, 1024×768 bochs VGA |
| Disk | 40 GiB sparse `IdbDisk`, name **`tiny10-ua-40g`** |
| Browser profile | `/home/agent/wm-profiles/win-ua` (persistent, host disk) |
| IndexedDB store | `Default/IndexedDB/http_127.0.0.1_4173.indexeddb.*` (~4 MB after diskpart; the MBR/NTFS structures and `C:\unattend.xml` survived browser and guest restarts) |

`browser.mjs` runs headless Chromium with `--remote-debugging-port=9333` and a
persistent profile; `ctl.mjs` attaches over CDP for screenshots, key scancodes
and typed text, so one emulated machine can be driven across many short
commands for hours.

```sh
agent-run node experiments/windows/unattended/browser.mjs &   # CDP on :9333
node experiments/windows/unattended/ctl.mjs open '<lab URL>'
node experiments/windows/unattended/ctl.mjs key shift+f10      # WinPE console
node experiments/windows/unattended/ctl.mjs line 'diskpart /s X:\dp.txt'
node experiments/windows/unattended/ctl.mjs shot /tmp/shot.png
```

## What worked

1. **Boot to Setup**: tiny10 page load → language screen in ~4.5 min
   (`results/tiny10-setup-language.png`). The official 22H2 media took ~6 min
   plus a keypress at `Press any key to boot from CD or DVD` (SeaBIOS only
   asks when the target disk already has a boot sector).
2. **WinPE console**: `Shift+F10` = scancodes `2A,44,AA,C4`; typing through
   `window.typeText` works. `browser.mjs` + `ctl.mjs` survived the whole
   session.
3. **Disk partitioning** (tiny10 WinPE, `diskpart /s X:\dp.txt`, ~5 min):
   ```
   Disk 0 is now the selected disk.
   DiskPart succeeded in cleaning the disk.
   DiskPart succeeded in creating the specified partition.
    100 percent completed
   DiskPart successfully formatted the volume.
   DiskPart marked the current partition as active.
   DiskPart successfully assigned the drive letter or mount point.
    Volume ###  Ltr  Label        Fs     Type        Size     Status   Info
   * Volume 1     C                NTFS   Partition      39 GB  Healthy
   ```
   `C:\unattend.xml` then persisted across reboots on the IDB disk.
4. **Answer-file deployment** in a stripped WinPE: base64 typed with
   `copy con X:\u.b64`, decoded and XML-validated by
   `deploy-unattend.vbs` (`size=4112 parse=True`,
   `results/unattend-parse-ok.png`). `certutil`, `findstr`, `where`,
   PowerShell and ADODB are absent; `cscript` + MSXML are present.
5. **Setup accepts the answer file**: with the fixes below, the log shows the
   windowsPE settings applied and
   `User has specified the language thru command line. Language selection UI
   won't be shown`, i.e. the unattended path is live.

### Answer-file gotchas (all measured)

- The list item elements are **`CreatePartition` / `ModifyPartition`**, not
  `Partition`. With `Partition`, Setup fails validation with
  `[setup.exe] SMI data results dump: ... /settings/DiskConfiguration/Disk/
  [DiskID="0"]/CreatePartitions/Partition ... Setting is not defined in this
  component` and `hrResult = 0x80220001`
  (`results/win10-setuperr-partition-setting.png`).
- With `UserData` present, `<ProductKey>` is **mandatory**. An empty
  `<ProductKey><WillShowUI>OnError</WillShowUI></ProductKey>` is not enough:
  Setup says `Windows cannot read the <ProductKey> setting ...`. A generic
  (non-activating) Microsoft install key is used in `unattend.xml`:
  `YTMG3-N6DKC-DKB77-7M9GH-8HVX7` (Windows 10 Home, matching `/IMAGE/INDEX 1`).
- XML comments are fine, but keep the typed file ASCII and CRLF.
- Typing into the emulated console drops the **first character of a line**
  that follows a previous Enter (observed: `find` arrived as `ind`). Prefix
  every typed line with a space and pace the input; the answer file is then
  byte-exact (`dir` size matches the host file, MSXML parses it).

## What failed

### 1. The installation media is unreadable from WinPE

Both local ISOs are **UDF-only repacks** whose ISO9660 tree is a stub:

| ISO | ISO9660 root | UDF root |
| --- | --- | --- |
| `tiny10-x64-23h2.iso` | `.` `..` only | `boot`, `efi`, `sources`, `setup.exe`, … |
| `win10-22h2.iso` | `README.TXT` only | `autorun.inf`, `boot`, `sources`, … |

Both WinPE images mount the CD as ISO9660 and cannot see the tree:

```
X:\Sources> dir D:\sources
File Not Found
X:\Sources> dir D:\boot
File Not Found
X:\Sources> reg query HKLM\SYSTEM\CurrentControlSet\Services\Udf
ERROR: The system was unable to find the specified registry key or value.
```

`udfs.sys` and `cdfs.sys` exist in the tiny10 WinPE; registering the `Udf`
service and forcing `fsutil volume dismount D:` did not make the volume
re-mount as UDF, and `sc.exe` is stripped. Evidence:
`results/tiny10-cd-sources-unreadable.png`,
`results/win10-cd-sources-unreadable.png`.

`bootmgr` reads the UDF tree (that is how Setup boots at all), but the WinPE
kernel has no UDF recognizer, so `D:\sources\install.esd` is unreachable and
an install could not copy files even if the disk were configured. A genuine
Microsoft ISO carries the full tree in ISO9660; these local copies do not.

### 2. Setup stops on the media, before it applies DiskConfiguration

With the accepted answer file, Setup parses the disk settings and discovers
the disk, then shows **"Select the driver to install"** with an empty driver
list and the `A media driver your computer needs is missing` dialog
(`results/win10-unattend-empty-disk.png`). Its own log at that point says
(`results/win10-engine-disk-supported.png`):

```
2026-11-29 09:21:31, Info  IBS  DetermineDeviceSupport:Disk 0 has the necessary driver support
2026-11-29 09:21:42, Info  IBS  GatherDiskInfo_ThreadFunc:Successfully reenumerated disks...
2026-11-29 09:22:03, Info  IBS  CallBack_DiskConfiguration_ParseUnattend: Parsing unattend.xml's DiskConfiguration setting...
```

but `ApplyUnattend` appears **0** times, so `WillWipeDisk`, the partition
creation and `InstallTo` are never applied.

That page is Setup's *driver* page (it has Browse/Rescan and "Hide drivers that
aren't compatible"), i.e. Setup thinks it is missing a driver for its
installation source. With an unreadable CD that is exactly what it would
report. **Consequence for the earlier notes:** the "Setup lists no disks"
reading was made with this same unreadable media, so it is not established by
the UI page alone; the engine log in this run says the disk is present and
supported. The disk is not proven guilty, and the media is.


## The device measurement (research §4)

Captured in the real tiny10 WinPE at the language screen; full text in
`winpe-device-measurement.md`.

- `pnputil /enum-devices /connected /class SCSIAdapter` → only
  `ROOT\spaceport\0000` (Storage Spaces, `spaceport.inf`). No `storahci`.
- `pnputil /enum-devices /connected /class HDC` →
  `PCI\VEN_8086&DEV_2922&SUBSYS_29228086&REV_02\3&11583659&0&FA`,
  "Standard SATA AHCI Controller", **Started**, `mshdc.inf` (msahci).
- `pnputil /enum-devices /connected /class DiskDrive` →
  `SCSI\Disk&Ven_v86_ATA&Prod_HD\4&396971b3&0&000000`, "v86 ATA HD",
  **Started**, `disk.inf`.
- `X:\Windows\setupact.log` (1,281 bytes at the language screen) contains one
  storage-related warning:
  `[setup.exe] UnattendSearchSetupSourceDrive: Unable to convert ARC path
  [MULTI(0)DISK(0)CDROM(0)] to NT path; status = 0x80070002`.

So the controller and disk are enumerated, started and usable by diskpart;
`storahci` is simply not the bound driver (`msahci` is). Setup's UI/engine
enumeration is the failing component. An unfiltered
`pnputil /enum-devices /connected` wedged that WinPE (blank 720×400, idle
CPU); the class-filtered queries are safe.

## Timings (this host, one vCPU, headless Chromium)

| Step | Time |
| --- | --- |
| Page load → Setup language screen (tiny10) | ~4.5 min |
| Page load → Setup language screen (official 22H2) | ~6 min |
| `diskpart` launch → first `list disk` answer | ~5 min |
| `clean`/`create`/`format`/`active`/`assign` (40 GiB) | ~5 min |
| Answer-file deploy (~5.5 KiB base64 typed + decode) | ~4 min |
| `setup.exe /unattend` → validation result | 2–4 min |
| `setup.exe /unattend` → empty-disk driver dialog | ~2 min |

No install, no first boot, no copy-phase timing was reached; do not quote one.

## Files

| Path | Purpose |
| --- | --- |
| `unattend.xml` | Answer file: Disk 0 wipe, one active NTFS primary, `/IMAGE/INDEX 1`, EULA, generic Home key, Windows 11 LabConfig bypass commands, tiny10 OOBE pass |
| `deploy-unattend.vbs` | Pure-VBScript base64 decoder + MSXML validation for stripped WinPE |
| `browser.mjs` | Long-lived headless Chromium with a CDP endpoint and persistent profile |
| `ctl.mjs` | CDP driver: screenshots, scancodes, paced typing, serial tail |
| `winpe-device-measurement.md` | The §4 measurement, transcribed with evidence |
| `results/` | Canvas screenshots referenced above |

## Honest limits

- No Windows installation, no first boot, no desktop, no activation.
- The 40 GiB disk is sparse IndexedDB; only ~4 MB has been written.
- The emulated storage is slow: `diskpart` needs minutes to enumerate, and
  Setup's own enumeration window may simply be too short; that hypothesis was
  not tested separately.
- Setup's `DiskConfiguration` path with a *readable* ISO and a fast storage
  backend remains unmeasured. Fixing the media (rebuild with ISO9660+Joliet)
  and/or the WinPE UDF recognizer is the prerequisite for the next attempt.
