# WinPE device measurement: why Setup lists no disks on v64

Taken 2026-11-29 inside the real tiny10 23H2 x64 WinPE (Windows 10.0.19041.1288)
on v64, q35 + AHCI (`8086:2922`) + 40 GiB `IdbDisk`, while the setup.exe
language window was open. This is the measurement requested by
`docs/research/windows-disk-enumeration.md` §4 ("did storahci bind?").

The canvas screenshots behind every block are in this directory's `results/`
artifacts (`winpe-*.png`); the text below is transcribed from them.

## Environment notes for reproduction

tiny10's WinPE is stripped: `findstr`, `certutil`, `where` and PowerShell are
absent. What is present: `find.exe`, `more.com`, `pnputil.exe`, `tar.exe`,
`expand.exe`, `diskpart.exe`, `copy con`. The Setup UI's log is **not** under
`X:\Windows\Panther\` at the language screen on this media; it is
`X:\Windows\setupact.log` (1,281 bytes at the language screen).

Commands used:

```
diskpart /s X:\dp.txt                     (list disk, then clean/create/format/active/assign)
pnputil /enum-devices /connected /class SCSIAdapter
pnputil /enum-devices /connected /class DiskDrive
pnputil /enum-devices /connected /class HDC
type X:\Windows\setupact.log
```

## `diskpart` → `list disk` (before partitioning)

```
  Disk ###  Status         Size     Free     Dyn  Gpt
  --------  -------------  -------  -------  ---  ---
  Disk 0    Online           40 GB      40 GB
```

Diskpart needed roughly five minutes from launch to its first device answer in
this session (the same slow enumeration Setup's UI eventually reports as a
missing media driver). After `select disk 0 / clean / create partition primary
/ format fs=ntfs quick / active / assign` (a `diskpart /s` script):

```
Disk 0 is now the selected disk.

DiskPart succeeded in cleaning the disk.

DiskPart succeeded in creating the specified partition.

 100 percent completed

DiskPart successfully formatted the volume.

DiskPart marked the current partition as active.

DiskPart successfully assigned the drive letter or mount point.

  Volume ###  Ltr  Label        Fs     Type        Size     Status   Info
  ----------  ---  -----------  -----  ----------  -------  -------  --------
  Volume 0     D   TINY10_23H2  CDFS   CD-ROM       3661 MB  Healthy
* Volume 1     C                NTFS   Partition      39 GB  Healthy
```

## `pnputil /enum-devices /connected /class SCSIAdapter`

```
Instance ID:              ROOT\spaceport\0000
Device Description:       Microsoft Storage Spaces Controller
Class Name:               SCSIAdapter
Class GUID:               {4d36e97b-e325-11ce-bfc1-08002be10318}
Manufacturer Name:        Microsoft
Status:                   Started
Driver Name:              spaceport.inf
```

Only the Storage Spaces pseudo-controller is in the SCSIAdapter class. There is
no `PCI\VEN_8086&DEV_2922…` device there — the v86 AHCI function is not bound to
`storahci`.

## `pnputil /enum-devices /connected /class HDC`

```
Instance ID:              PCI\VEN_8086&DEV_2922&SUBSYS_29228086&REV_02\3&11583659&0&FA
Device Description:       Standard SATA AHCI Controller
Class Name:               HDC
Class GUID:               {4d36e96a-e325-11ce-bfc1-08002be10318}
Manufacturer Name:        Standard SATA AHCI Controller
Status:                   Started
Driver Name:              mshdc.inf
```

The same PCI function (`8086:2922`) **is** enumerated, started, and bound to the
inbox legacy AHCI/PCI-IDE driver set in `mshdc.inf` (msahci). Class HDC, not
SCSIAdapter.

## `pnputil /enum-devices /connected /class DiskDrive`

```
Instance ID:              SCSI\Disk&Ven_v86_ATA&Prod_HD\4&396971b3&0&000000
Device Description:       v86 ATA HD
Class Name:               DiskDrive
Class GUID:               {4d36e967-e325-11ce-bfc1-08002be10318}
Manufacturer Name:        (Standard disk drives)
Status:                   Started
Driver Name:              disk.inf
```

The disk is enumerated behind the working AHCI miniport (`SCSI\` enumerator),
started, with `disk.inf` bound. There is no failed (CM_PROB) device.

First attempt note: the unfiltered `pnputil /enum-devices /connected` wedged
this WinPE — the canvas dropped to a blank 720x400 text mode with the guest
idle (steady ~1% of one core), and it never returned. The class-filtered
queries above are safe and repeatable. Whether the wedge is pnputil's full
device pass or the same storage-stack stall is unproven.

## `X:\Windows\setupact.log` (complete, at the language screen)

```
2026-11-29 07:57:45, Info                  UI     Determining whether we should run ConX or legacy setup
2026-11-29 07:57:45, Info                         Running WinPE. Continue to run legacy setup
2026-11-29 07:57:45, Info                  UI     Initializing Media class driver for audio support
2026-11-29 07:58:04, Info                  UI     Initializing media class driver status: 0
2026-11-29 07:58:05, Info                  UI     Determining if we are in WDS/Unattend mode
2026-11-29 07:58:24, Warning                      [setup.exe] UnattendSearchSetupSourceDrive: Unable to convert ARC path
                                                   [MULTI(0)DISK(0)CDROM(0)] to NT path; status = 0x80070002.
2026-11-29 07:58:24, Info                         No need to hide autorun
2026-11-29 07:58:24, Info        [0x0a000a] UI     Autorun:Autorun core successfully initialized!!!
2026-11-29 07:58:25, Info        [0x0a000b] UI     Autorun:Autorun UI successfully initialized!!!
2026-11-29 07:58:26, Info                  UI     AppWindow has layout style 0
2026-11-29 07:58:28, Info                  UI     NavWindow has layout style 0
2026-11-29 07:58:29, Warning          [0x0a0180] UI  Failed to change the UI language to en-us.
2026-11-29 07:58:33, Info        [0x0a011c] UI     WizardDialogPost::SetActive
```

(Column padding trimmed; message text verbatim. The 1,281-byte file is the whole
log at this point — Setup has not yet tried to enumerate fixed disks for the UI.
The `UnattendSearchSetupSourceDrive` warning is Setup failing to convert the
CD's ARC path `[MULTI(0)DISK(0)CDROM(0)]` to an NT path, status
`0x80070002` = `ERROR_FILE_NOT_FOUND`.)

## What this says

- The storage stack is **not** missing a driver and no device has a problem
  code: AHCI is `Started` on `mshdc.inf`, the disk is `Started` on `disk.inf`,
  and diskpart can clean/partition/format/assign it (NTFS 39 GB, `C:`).
- `storahci` is **not** the bound driver; the inbox `msahci` path (`mshdc.inf`,
  class HDC) handles the emulated controller. So "inbox SCSIAdapter driver
  missing" is not the failure mechanism.
- Setup's own engine agrees: a later `/unattend` run logs
  `DetermineDeviceSupport:Disk 0 has the necessary driver support` twice and
  `GatherDiskInfo_ThreadFunc:Successfully reenumerated disks...`, then parses
  the answer file's `DiskConfiguration`.
- What Setup then cannot do is read its installation source: the CD mounts as
  an empty ISO9660 volume (both local ISOs are UDF-only), so the UI shows the
  driver page with "A media driver your computer needs is missing". The
  ARC-path conversion warning above is the same problem seen at startup.
  Therefore the earlier "Setup enumerates no disks" conclusion is not
  established by that page; the media is the measured blocker.

