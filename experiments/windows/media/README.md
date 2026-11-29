# Readable tiny10 media: ISO9660 + Joliet rebuild

The two Windows images staged for the v64 lab (`tiny10-x64-23h2.iso`,
`win10-22h2.iso`) are UDF-only repacks: their ISO9660 root is empty (tiny10) or
holds only `README.TXT` (22H2). `bootmgr` reads UDF, so Setup boots, but WinPE
mounts the disc as ISO9660/CDFS and the stripped images have no UDF service, so
`D:\sources\install.esd` was unreachable. That media defect is what stopped the
first unattended attempt.

This directory holds the rebuild tool, the structural verification and the
measured result of booting the rebuilt image in the real v64 lab.

**Result (2026-11-29): the media defect is fixed.** WinPE lists and opens
`D:\sources\install.esd` (3,135,611,742 bytes) from the rebuilt ISO. Setup then
reads the image and reports
`CollectInformationForImage: Source image file 'D:\Sources\install.esd' has 1
sub-image(s)`, so the installation source is now readable end to end. The run
still did not install; it stopped one step earlier than before, on an
**answer-file edition mismatch** (Home product key vs the ESD's only image,
`EnterpriseS`), not on the media. Details and exact log lines below. No Windows
installation or first boot is claimed.

## What the rebuild does

`build-readable-iso.py` reads the UDF tree of the source image through pycdlib,
writes a new ISO9660 **level 2** + **Joliet level 3** image with the same volume
label, and copies each file's data by streaming it from the source extents, so
no 3 GiB extraction and no whole-file RAM buffer is needed. It then recreates
the El Torito catalog:

| Entry | File | Sectors | `load_rba` (new ISO) |
| --- | --- | ---: | ---: |
| initial (BIOS, platform 0) | `boot/etfsboot.com` | 8 | 975 |
| section (UEFI, platform 0xEF) | `efi/microsoft/boot/efisys.bin` | 2880 | 255 |

Sector counts match the source catalog exactly (4096 and 1,474,560 bytes), and
the boot files' SHA-256 values match the source UDF copies
(`f425e135…` and `1525b5ab…`).

Two deliberate deviations from the source tree, both recorded in the build
command:

- `/autounattend.xml` is dropped. tiny10 ships a vendor answer file whose
  `<ProductKey>` has no key; once the root is readable Setup would auto-consume
  it and fail validation. The explicit answer file is the one under test.
- the experiment's `unattended.xml` is added as `/unattend.xml` (4,184 bytes),
  so WinPE runs `setup.exe /unattend:D:\unattend.xml` without base64-typing it
  into the guest. The file itself is unchanged.

Joliet names are the original UDF names; the eight UDF names longer than the
64-character Joliet limit get a stable `~<sha1-8>` suffix. The ISO9660 view is
a deterministic 31-character level-2 tree with `;1` versions, which keeps the
boot chain (`BOOTMGR`, `BOOT\BCD`, `BOOT\BOOT.SDI`, `SOURCES\BOOT.WIM`,
`EFI\MICROSOFT\BOOT\EFISYS.BIN`) valid without relying on Joliet.

## Measured image

| Field | Value |
| --- | --- |
| Path | `/home/agent/assets/tiny10-readable.iso` (outside git) |
| Size | 3,835,396,096 bytes |
| SHA-256 | `14efc4e76eca0a29ad21928edd6c927401a07da65e5795cae5328dfb0d830df4` |
| Volume label | `TINY10_23H2_X64` |
| Filesystems | ISO9660 level 2, Joliet level 3 (no UDF) |
| Files | 904 from the UDF tree + `/unattend.xml` = 905 |
| `sources/install.esd` | 3,135,611,742 bytes, SHA-256 `42d234f69a8cacb657ac67b24b72b40a3c3ce8844ec0d947c9e2ca862e819cfb` (identical to the source UDF file) |

Structural verification (pycdlib, after the final build):

```
ISO9660 root: AUTORUN.INF;1 BOOT BOOT.CAT;1 BOOTMGR.EFI;1 BOOTMGR;1 EFI
              SETUP.EXE;1 SOURCES SUPPORT UNATTEND.XML;1
Joliet root : autorun.inf boot boot.cat bootmgr bootmgr.efi efi setup.exe
              sources support unattend.xml
ISO9660 /EFI/MICROSOFT/BOOT: BCD;1 CDBOOT.EFI;1 CDBOOT_NOPROMPT.EFI;1
              EFISYS.BIN;1 EFISYS_NOPROMPT.BIN;1 FONTS MEMTEST.EFI;1
              RESOURCES WINSIPOLICY.P7B;1
/sources listing: 173 entries, 3,697,408,208 bytes, INSTALL.ESD;1 present
```

`dir D:\sources` in WinPE reports the same 173 files / 3,697,408,208 bytes, and
`dir D:\sources\install.esd` reports 3,135,611,742 bytes.

## Run configuration and evidence

| Field | Value |
| --- | --- |
| Page | `http://127.0.0.1:4174/windows.html?machine=q35&disk=40960&mem=2048&iso=/tiny10.iso&diskname=tiny10-readable-40g` |
| Server | `WM_TINY10_ISO=/home/agent/assets/tiny10-readable.iso pnpm --filter @wirtualize/webmachine-web preview --port 4174` |
| Machine | v64 pinned build, q35 + AHCI, ACPI, 1 CPU, 2048 MiB, 1024x768 bochs VGA |
| Disk | 40 GiB sparse `IdbDisk`, name `tiny10-readable-40g` (fresh profile) |
| Browser | headless Chromium 159 via `unattended/browser.mjs` + `ctl.mjs` (CDP :9333) |
| Profile | `/home/agent/wm-profiles/win-readable` (4.9 MB after the run; the disk was never partitioned) |

Port 4173 was already bound by another session's dev server, and IndexedDB is
keyed by origin, so this run used a fresh profile and a fresh disk name instead
of the earlier `tiny10-ua-40g` store. The answer file is byte-identical to
`../unattended/unattend.xml`; the guest-side `diskpart` step from the earlier
run was not needed because `DiskConfiguration` wipes and partitions Disk 0.

Evidence in `results/` (`ctl.mjs shot`, real VGA canvas):

| File | Shows |
| --- | --- |
| `tiny10-readable-setup-language.png` | Setup language screen from the rebuilt ISO (boot chain works) |
| `tiny10-readable-winpe-console.png` | WinPE `cmd.exe` at `X:\Sources` |
| `tiny10-readable-dir-sources.png` | `dir D:\sources` → 173 files, 3,697,408,208 bytes |
| `tiny10-readable-install-esd.png` | `dir D:\sources\install.esd` → 3,135,611,742 bytes |
| `tiny10-readable-dir-root.png` | `dir D:\` → volume `TINY10_23H2_X64`, `unattend.xml` 4,184 |
| `tiny10-readable-no-matching-images.png` | "Select the operating system you want to install — No images are available" |
| `tiny10-readable-setuperr-e0052.png` | `setuperr.log`: `CallBack_SelectImageOrShowUi: There are no matching OS images`, `No images are available[gle=0x00000002]` |
| `tiny10-readable-setupact-esd-read.png` | `setupact.log`: ESD path/size/sub-image lines |
| `tiny10-readable-setupact-edition-mismatch.png` | `setupact.log`: product-key edition `Core` vs image `EnterpriseS` |

`setupact.log` excerpts (transcribed from the screenshots):

```
2026-11-29 10:02:41, Info  IBS  No <Path> was specified in an <InstallFrom> element for <OSImage>; will assume default one
2026-11-29 10:02:55, Info       SetOSImageInfoOnBB: Windows image file location is [D:\Sources\install.esd]
2026-11-29 10:02:55, Info       CollectInformationForImage: Size of 'D:\Sources\install.esd' is 3135611742
2026-11-29 10:02:55, Info       CollectInformationForImage: Source image file 'D:\Sources\install.esd' has 1 sub-image(s)
2026-11-29 10:02:55, Info       CDepImageInfoSetCache::UpdateCachedInfoSet: Caching image info for [D:\Sources\install.esd]
2026-11-29 10:04:15, Info       CDepImageInfoSetCache::GetCachedInfoSet: Found cached image info for [D:\Sources\install.esd]
2026-11-29 10:04:15, Info  IBS  Callback_ProductKey_Validate: EditionID for product key is Core.
2026-11-29 10:04:15, Info  IBS  ConstructOSImageConstraints: Setup is not in keyless mode.
2026-11-29 10:04:15, Info  IBS  DumpXmlInfoConstraints: Constraint [0]; ElementPath = [EditionID]; ElementValue = [Core]
2026-11-29 10:04:15, Info [0x0606cc] IBS CDepImageXmlInfo::GetEditionID: EditionID=EnterpriseS, Flags=EnterpriseS
2026-11-29 10:04:15, Info  IBS  SelectOSImages: Using EditionID as constraint and couldn't find any matching image, try to select foundation image
2026-11-29 10:04:15, Error [0x0603ef] IBS CallBack_SelectImageOrShowUi: There are no matching OS images
2026-11-29 10:04:23, Info       CallBack_DiskConfiguration_ParseUnattend: Parsing unattend.xml's DiskConfiguration setting...
2026-11-29 10:04:23, Info [0x0606cc] IBS <DiskConfiguration>: DisableEncryptedDiskProvisioning value was specified
```

`ApplyUnattend` still does not appear. `DiskConfiguration` is parsed after the
image-selection failure, and the UI waits on the OS list, so the disk is never
wiped and `ImageInstall` never starts. The ESD contains one image and its
EditionID is `EnterpriseS`; the answer file supplies the Windows 10 Home
default key `YTMG3-N6DKC-DKB77-7M9GH-8HVX7`, whose EditionID is `Core`. Setup
builds its image constraint from the key, so `/IMAGE/INDEX 1` cannot match.
This is an answer-file defect, not a media or storage defect.

## Timings (this host, one vCPU, headless Chromium)

| Step | Time |
| --- | ---: |
| Rebuild ISO (stream 3.83 GB, write 3.84 GB) | 71.1 s |
| Structural verify + full `install.esd` SHA-256 re-read | ~60 s |
| Page open → Setup language screen | 8.5 min |
| Shift+F10 → WinPE prompt | ~20 s |
| `dir D:\sources` → listing complete | ~25 s |
| `setup.exe /unattend` → "Setup is starting" | < 30 s |
| "Setup is starting" → "No images are available" | ~9.5 min |
| Whole session (open → last screenshot) | ~24 min |

No install, copy phase, reboot or first boot was reached; do not quote an
install time. The 40 GiB IDB store stayed at ~80 KB: nothing was partitioned or
written.

## Reproduce

```sh
# once
pnpm install
pnpm setup:v64 && pnpm setup:v64-demo          # pinned v64 + BIOS + v64 assets
pnpm build

# rebuild the media (pycdlib 1.22; the venv used for this run)
/tmp/opencode/isoenv/bin/python experiments/windows/media/build-readable-iso.py \
  --drop /autounattend.xml \
  --unattend experiments/windows/unattended/unattend.xml \
  /home/agent/assets/tiny10-x64-23h2.iso \
  /home/agent/assets/tiny10-readable.iso
sha256sum /home/agent/assets/tiny10-readable.iso   # expect 14efc4e7…

# boot it
WM_TINY10_ISO=/home/agent/assets/tiny10-readable.iso \
  pnpm --filter @wirtualize/webmachine-web preview --host 127.0.0.1 --port 4174 &
WM_CDP_PORT=9333 WM_PROFILE=/home/agent/wm-profiles/win-readable \
  agent-run node experiments/windows/unattended/browser.mjs &
node experiments/windows/unattended/ctl.mjs open \
  'http://127.0.0.1:4174/windows.html?machine=q35&disk=40960&mem=2048&iso=/tiny10.iso&diskname=tiny10-readable-40g'
node experiments/windows/unattended/ctl.mjs key shift+f10
node experiments/windows/unattended/ctl.mjs line ' dir D:\sources'
node experiments/windows/unattended/ctl.mjs line ' X:\sources\setup.exe /unattend:D:\unattend.xml'
```

Source ISO stays untouched at
`/home/agent/assets/tiny10-x64-23h2.iso` (`a11116c0…`, 3,839,819,776 bytes);
the rebuild only reads it.

## Next step (not measured)

Supply an `EnterpriseS` generic/KMS client key for the ESD's single image in
the answer file's `<ProductKey>` (or remove the key constraint and accept the
image picker) and rerun. That must be measured before any install is claimed;
the disk path and the media are now both ready to be exercised.

## EnterpriseS key run: install in progress (2026-11-29)

The ESD metadata was read from the image header (XML resource at offset
3,135,603,008): one image, `INDEX 1`, `EDITIONID EnterpriseS`,
`NAME "Windows 10 Enterprise LTSC 2021"`, build `10.0.19044.3324`, `en-US`.
`unattend.xml` therefore changed only the product key (Home
`YTMG3-…` → EnterpriseS KMS client `M7XTQ-FN8P6-TTKYV-9D4CC-J462D`) and added
`OSImage/WillShowUI=OnError`; `DiskConfiguration`, the partitions and
`/IMAGE/INDEX 1` are unchanged.

The ISO was rebuilt with that answer file:
`/home/agent/assets/tiny10-readable.iso`, 3,835,396,096 bytes, SHA-256
`1043b5ebc8cbf8fe7d7db86924a65fa5ad0f929bc6073ede805ae72117d510b4`
(previous build `14efc4e7…`). Run: fresh profile `win-ltsc`, port 4176, q35/AHCI,
40 GiB `IdbDisk` `tiny10-ltsc-40g`, 2048 MiB, 1 vCPU.

The key change worked. Setup skipped the language page, selected the image and
applied the answer file's disk configuration:

```
11:10:23  DetermineDeviceSupport:Disk 0 has the necessary driver support
11:10:23  PublishDiskInfoOnBlackboard: Successfully serialized disk info.
11:10:23  CallBack_EditionID: Build is staged
11:10:23  DiskSpaceReqs: Windows image size (from metadata) = [7848047135] bytes
11:10:23  DiskSpaceReqs: Windows image size after padding = [9438158216] bytes
11:10:24  PANTHR User selected clean install option
11:10:24  CallBack_SetSelectedImageInfoOnBB: Exit
11:10:24  CallBack_EditionID: PID Range Part Number = [RSS]X21-83261
```

`C:` was created, formatted and populated: `dir C:\` shows `$WINDOWS.~BT`
(11:24), `$WINDOWS.~LS` (11:25), `PerfLogs`, `Program Files`,
`Program Files (x86)`, `Users`, `Windows` (11:36), with 42,312,187,904 bytes
free. The 40 GiB sparse IDB store grew from ~80 KB to **2.1 GB**.

Setup progress (real canvas): "Copying Windows files" completed, then
"Getting files ready for installation" advanced 0% (11:28), 43% (12:19), 55%
(12:30), 66% (12:40), 73% (12:52), 78% (13:05), 91% (13:19) and **97% at
13:31**, where it stopped advancing through 13:53 (22 minutes unchanged). The
40 GiB sparse IDB store grew from ~80 KB to **4.2 GB** by 13:19.

**The host-side store then disappeared.** At 13:19
`Default/IndexedDB/http_127.0.0.1_4176.indexeddb.leveldb` held 4.2 GB; by 13:31
the origin directory was gone (the `IndexedDB` parent's mtime is 13:28) and the
whole profile is 4.9 MB. Chromium kept the emulator alive at ~4.1 GB RSS and
the guest still rendered 97%, but no further progress was made. The cause is
not established: Chromium storage eviction under host disk pressure (6.3–6.7 GB
free of 115 GB at the time) is the plausible explanation, and nothing in the
page reported an error. So the apply phase wrote ~4 GB to the host disk and
then stalled when that backing store vanished; no reboot, first boot or OOBE
happened. Evidence: `results/tiny10-ltsc-*.png` (notably
`tiny10-ltsc-applying-91.png` → `tiny10-ltsc-applying-97.png` →
`tiny10-ltsc-stalled-97.png`).

The run was stopped at 13:53, about 2 h 25 min after Setup started and 2 h
after the apply phase began; the copy/apply rate was ~0.4–1.1 percentage points
per minute, so even without the eviction a full apply plus features/updates
would have taken well over the two-hour budget.

Next step for the install path: give the disk a backing store that survives the
run (`--unlimited-storage`, OPFS, or a memory disk for a copy-phase proof) and
check host free space before starting. The product-key/image-selection blocker
is solved; the open one is host-side persistence and the emulated apply rate.

## Honest limits

- No Windows installation, first boot, desktop or activation.
- The rebuilt ISO is not a Microsoft-signed original and has no UDF tree; the
  ISO9660/Joliet rebuild is the point of the experiment. It is not committed
  (copyright), and the builder requires pycdlib.
- Eight Joliet names are shortened with a hash suffix; the install payload is
  untouched. The `support/` tools are not needed by Setup.
- The v64 lab is one emulated CPU; every step is minutes. This run used a fresh
  profile because port 4173 was occupied, so it did not reuse the earlier
  `tiny10-ua-40g` NTFS volume.
