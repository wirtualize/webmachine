# nano11 on a FAT media disk (Windows 11 25H2)

Status 2026-11-30. This is the follow-up to the CD path in
[`../README.md`](../README.md) and the q35/BDS measurement in
[`README.md`](README.md): the El Torito/ATAPI start is the part OVMF times
out on, and the full 2.46 GB ISO does not fit the synchronous UEFI CD load.
This experiment builds the medium Windows Setup actually reads — a fixed
FAT32 EFI System Partition on an MBR disk — and attaches it as v64's `hda`
while a 40 GiB `IdbDisk` is the install target on `hdb`.

## Why a FAT disk instead of the CD

| Path | Reading the install tree | Measured |
| --- | --- | --- |
| UDF ISO as CD, OVMF | OVMF ATAPI → El Torito | `BdsDxe: starting Boot0001 … Time out`, falls to the shell (`nano11/results/2026-11-30-nano11-sync-trim.json`) |
| UDF ISO as CD, SeaBIOS | WinPE has no UDF service | Setup cannot read `sources\install.esd` (`../README.md`) |
| FAT32 ESP as `hda`, OVMF | OVMF's FAT driver over q35 AHCI | this experiment |

Windows Setup reads the same partition twice: `bootmgfw.efi` from the ESP
boots `sources\boot.wim` into WinPE, and WinPE's in-box FAT driver then opens
`sources\install.esd` from the same volume. Keeping both on one volume is
deliberate: Setup resolves the install image relative to its boot media, so
splitting `boot.wim` and `install.esd` across two disks would need a
drive-letter-dependent `/installfrom` path.

## Disk layout

`media/build-fat-media.py` writes:

```
LBA 0          MBR, one partition, type 0xEF
LBA 2048       FAT32 BPB + FSInfo, 2 FATs, 4 KiB clusters
partition      \EFI\BOOT\BOOTX64.EFI
               \EFI\Microsoft\Boot\*        (BCD, bootmgfw.efi, fonts, …)
               \boot\*                      (BCD, boot.sdi, fonts, …)
               \bootmgr, \bootmgr.efi, \setup.exe
               \sources\*                   (boot.wim, install.esd, setup files)
               \Autounattend.xml            (optional, --put)
```

The tree is streamed straight from the ISO's UDF namespace into the image
(no host-side second copy). `--exclude sources/install.esd` builds a smaller
boot-only image for probing. The FAT writer implements the MBR, BPB/FSInfo,
FAT chains, 8.3 short names and LFN entries; the script reopens the finished
image with **pyfatfs** (an independent FAT implementation) and compares every
file's size and SHA-256.

Measured image (2026-11-30):

| Image | Contents | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| full | 953 files incl. `boot.wim` 579,145,089 and `install.esd` 1,624,865,266 | 2,480,956,416 | `20197f6c6a8b032a…` (first 16 hex; recorded in the run result) |

## SDK and page plumbing

- `V64BootSpec.mediaDisks` (packages/v64) attaches up to two whole-disk
  images as `hda`/`hdb`. With one media disk the target `disk` becomes `hdb`;
  with two it moves to hot-plug SATA port 3 (q35 only). `stats().mediaDisks`
  reports what was attached.
- `/windows.html?media=/nano11-fat.img&iso=none…` loads the image into an
  ArrayBuffer and passes it as `mediaDisks`. Chromium refuses one fetch whose
  response body exceeds 2 GiB — measured 1.8 GB succeeds, 2.48 GB throws
  `TypeError: Failed to fetch` — so the page fetches <1 GiB ranges and streams
  them into the final buffer (peak memory: one image).
- `vite.config.ts` serves `/nano11-fat.img` and `/nano11-boot.img` from
  `/home/agent/.cache/wm-nano11/` (outside git) with Range support.

## Run

One Chromium, isolated port, 2048 MiB guest, 2 vCPUs with the SM
multicore JIT, OVMF, q35, no CD, no TPM (LabConfig bypass, as nano11 already
ships hardware checks bypassed), target 40 GiB `IdbDisk` named `nano11-hdb`:

```sh
python3 experiments/windows/media/build-fat-media.py \
  /home/agent/assets/nano11-25h2.iso /home/agent/.cache/wm-nano11/nano11-fat.img \
  --put experiments/windows/nano11/Autounattend.xml:Autounattend.xml

node experiments/windows/nano11/run-fat.mjs \
  --media /nano11-fat.img --mem 2048 --cpus 2 --disk 40960 \
  --diskname nano11-hdb --minutes 110 --interval 30 --port 4477 --fresh \
  --out /tmp/opencode/nano11-fat-run
```

`run-fat.mjs` keeps a CDP `durableStorage` grant alive (the page's own
`persist()` is denied on a loopback HTTP origin), deletes the 2.4 GB server
image once it is in guest memory, and checkpoints canvas PNGs, serial text and
`machine.stats()` every 30 s.

## Measured results

Run: `results/2026-11-30T09-00Z-nano11-fat-media.json`; screenshots
`results/2026-11-30-fat-full-bds.png` and
`results/2026-11-30-fat-stub-winrecovery.png`.

- 2.48→2.55 GB image in guest memory and deleted from the host in **~7 s**;
  OVMF reaches its 1280×800 console at **+38 s**.
- **BDS enumerates and starts the disk**: at **218 s** OVMF prints
  `BdsDxe: loading Boot0001 "UEFI v86 ATA HD" from PciRoot(0x0)/Pci(0x1F,0x2)/Sata(0x0,0xFFFF,0x0)`
  and `BdsDxe: starting Boot0001 …`. No ATAPI/CD timeout, no shell fallback.
- **The Windows boot manager runs**: a probe image with `boot.wim` replaced by
  4 MiB of zeroes (344,073,216 B) reaches the Windows Recovery UI
  (`File: \windows\system32\boot\winload.efi`, `Error code: 0xc00000bb`)
  at 1280×800. That error is the expected result of a WIM that has no loader:
  `bootmgfw.efi`, the BCD and the ramdisk handoff all executed under v64.
- **Full media does not reach WinPE inside the run window.** After
  `BdsDxe: starting`, the canvas stays on the TianoCore logo while bootmgr
  reads the 579 MB `boot.wim` into the ramdisk. Observed 25 min (2 vCPU), 11.5
  min (2 vCPU, second run) and 7.6 min (1 vCPU) with no UI change; the stub
  proves this is load time, not a loader hang. Reading `install.esd`
  (1.62 GB) would follow before apply. Setup UI / install is **not** claimed.

Do not read "BDS started the disk" or the recovery screen as "Windows Setup
ran": the boot stack is proved, the WinPE/Setup phase was not observed.

## Throughput and the minimal boot.wim (2026-11-30)

The earlier 25-minute logo stall was **not** the FAT/AHCI read. Two independent
measurements separate the phases:

- A **valid** WIM whose `winload.efi` is empty makes bootmgr read the WIM, start
  winload and then draw its `0xc00000bb` recovery screen. Time from the serial
  `BdsDxe: starting Boot0001` line to that screen is the read of that WIM.
  A 300 MiB (314,229,843 B) probe WIM took **28 s on q35/AHCI, 2 vCPU + smpJit**
  (~11 MB/s), **18 s with 1 vCPU** (~17.5 MB/s) and **80 s on i440fx/IDE**
  (~3.9 MB/s). Reading the original 579 MB `boot.wim` at 11–17 MB/s is therefore
  **34–52 s**, not tens of minutes.
- A zero-filled or truncated WIM is not a valid probe: bootmgr rejects it in
  about two seconds without reading the data (measured with a 32 MiB zero stub
  and a 64 MiB truncation of the real WIM).
- **Cluster size**: 8 KiB FAT32 clusters boot (and halve the cluster chain versus
  4 KiB). **16 and 32 KiB clusters make OVMF's FAT driver report
  `failed to load Boot0001 … Not Found`** and fall through to the UEFI shell, so
  8 KiB is the largest usable cluster size on this firmware.
- **512 MiB guest RAM** fails before the read finishes; 2048 MiB is used.

`experiments/windows/nano11/probe-throughput.mjs`,
`results/2026-11-30-throughput-and-minimal-wim.json` and the per-run JSONs
record the timings. One run per configuration on a shared host.

### Trimming `sources/boot.wim`

`minimize-bootwim.py` applies the WIM to a directory, deletes a documented set
and re-captures it with wimlib-imagex (no Python WIM writer). Results:

| Level | Contents removed | WIM bytes |
| --- | --- | ---: |
| original | — | 579,145,089 |
| aggressive | WinSxS, SysWOW64, spare boot sets, DriverStore, wbem, Dism, servicing, Speech, Recovery, non-en-US locales, bitmap fonts, NIC/HBA drivers | 284,006,545 |
| aggressive, drivers restored | same without the driver/DLL deletions | 315,076,729 |
| "minimal" (keep WinSxS/DriverStore/wbem/Dism/servicing) | SysWOW64, spare boot sets, bitmap fonts, logs | 572,302,187 |

Two findings matter:

1. Only WinSxS removal shrinks the image. SysWOW64, `Windows/Boot/PXE*` and most
   bitmap fonts are hardlinked into WinSxS, so deleting those paths removes the
   link, not the payload (the "minimal" capture is 7 MB smaller than the
   original).
2. The first aggressive capture removed `ndis.sys`; WinPE loads ndis **even with
   no NIC attached** and stopped at `0xc000000f` on
   `\windows\system32\drivers\ndis.sys`. Restoring `System32/drivers/*` produced
   the 315 MB image. A trimmed WIM must keep the whole inbox driver shelf until
   the boot is known good.

The trimmed images boot the Windows boot manager and start winload; the
remainder of the boot is covered below.

## Install attempts (2026-11-30)

Media: the **original** `sources/boot.wim` (579,145,089 B) and
`sources/install.esd` (1,624,865,266 B), 8 KiB FAT clusters, `Autounattend.xml`
at the root, no CD, no TPM, 2048 MiB, 40 GiB `IdbDisk` target. Four runs:

| Machine | vCPU | CPU preset | Window | Canvas | Target writes |
| --- | --- | --- | ---: | --- | --- |
| q35/AHCI, smpJit | 2 | default | 15.2 min | TianoCore logo only | none |
| q35/AHCI | 1 | default | 10.2 min | TianoCore logo only | none |
| q35/AHCI | 1 | x86-64-v2 | 15.2 min | TianoCore logo only | none |
| q35/AHCI, smpJit | 2 | default, 4096 MiB | 22.2 min | TianoCore logo only | none |
| i440fx/IDE | 1 | default | **35.2 min** | TianoCore logo only | none |

"None" is checked, not assumed: every IndexedDB origin under the browser
profile stayed at 72 KiB, so the guest never wrote a partition or a file to the
40 GiB target. The emulated CPU keeps retiring instructions in every run (the
32-bit counter advances every checkpoint), and the final canvas is
byte-identical to the committed post-BDS TianoCore screenshot. The same media
with the 300 MiB probe WIM reaches winload in 18–28 s, and a probe with
`ndis.sys` removed reaches winload's own error screen in 28 s — so the read,
bootmgfw, BCD and winload all run; the stall is **after** the winload handoff,
in the Windows 11 25H2 WinPE kernel/display path under v64's UEFI machines.
The 315 MB trimmed WIM behaved identically. Windows Setup UI was not reached
and no install is claimed.

Evidence: `results/2026-11-30-install-attempts.json`, the four
`2026-11-30-install-*.log` checkpoint logs and two logo screenshots.

## Discriminator 2026-11-30: tiny10's WinPE on the same FAT ESP

The boot stack and the read were ruled out above, so the open question was
whether **v64's OVMF/display handoff** or the **Windows 11 25H2 WinPE kernel**
was at fault. The control swaps only the WinPE: tiny10 23H2's
`sources/boot.wim` (Windows 10 19044, 421,782,351 B, sha256
`cbcca3c2…0d68`) into a FAT ESP built from the tiny10 tree (boot-only,
`install.esd` excluded, no answer file), attached exactly like the nano11
media: MBR type 0xEF, FAT32 8 KiB clusters, OVMF q35/AHCI, 1 vCPU,
2048 MiB, HD boot, 40 GiB `IdbDisk` on `hdb`, no CD.

Result (**passed**): the machine was `running` at **+31 s**, a solid
full-screen Setup background appeared at **+151 s**, and the **Windows Setup
language page** (Language / Time and currency / Keyboard, "Next") was on the
canvas at **+181 s** — 3.0 minutes after page open, from the same medium the
25H2 WinPE never leaves. Serial had only the two `BdsDxe` lines (WinPE runs
without serial debug). Setup stayed on that page until the operator stopped at
+541 s. Build + verify: 772,365,312 B, sha256 `fe8c15dd…06bb`, 880 files, all
re-read and compared. Evidence:
`results/2026-11-30-tiny10-fat-control.json`,
`results/2026-11-30-tiny10-fat-setup-language.png`,
`results/2026-11-30-tiny10-fat-control.log`.

So the FAT ESP, OVMF's FAT driver, bootmgr/BCD, winload, the ramdisk handoff
and v64's display path all run a real WinPE to a real Setup UI in this
configuration. **The blocker is the 25H2 WinPE itself**, not the firmware or
display handoff.

## nano11's source tree with tiny10's WinPE

To see whether the 25H2 source tree is usable by an older WinPE, a second FAT
image carried the **whole nano11 tree** (953 files, 2,391,349,248 B) with only
`sources/boot.wim` replaced by tiny10's, plus the nano11 `Autounattend.xml`
(DiskID 1, Pro key, LabConfig bypasses). Same machine (1 vCPU, 2048 MiB,
no CD).

Result: the tiny10 WinPE painted "Setup is starting" at **+188 s** (the
answer file suppressed the language page), then at **+489 s** showed Setup's
**"Select the driver to install"** page with a modal *Load driver* box:

> A media driver your computer needs is missing. This could be a DVD, USB or
> hard disk driver. If you have a CD, DVD, or USB flash drive with the driver
> on it, please insert it now.

The driver list was empty and nothing was written to the target `IdbDisk`
(the fresh origin's store stayed at 72 KiB), so `DiskConfiguration` never
ran. That is Windows 10 19044's Setup refusing the 25H2 (26200) source tree —
a Setup-version/source mismatch, exactly the behaviour the earlier
unattended work tied to an unreadable installation source, not to the disk
(`../unattended/README.md`: WinPE's `msahci`/`v86 ATA HD` are Started and
`diskpart` works; the driver page meant the source was unreadable). It does
not contradict the control: the same WinPE booted normally. A WinPE-only
`diskpart` probe that would have printed `list disk`/`list volume` was
launched but interrupted before its scheduled keys; it is not evidence.
Evidence: `results/2026-11-30-nano11-esd-tiny10-winpe.json` and its three
screenshots/log.

Remaining blocker, precisely: **the Windows 11 25H2 WinPE kernel
(build 26200) does not reach a frame after winload under v64's UEFI machines**,
while a 19044 WinPE reaches Setup on identical media in 3 minutes. The next
probe is a serial/EMS or boot-log channel for the 25H2 WinPE (its BCD loader
object is `{7619dcc9-fafe-11d9-b411-000476eba25f}` in
`EFI/Microsoft/Boot/BCD`), or a different Windows 11 WinPE (22H2/23H2) to
separate "25H2" from "any Win11 WinPE".

## The 25H2 WinPE never reaches user mode (2026-11-30)

To separate "the kernel stops" from "only Setup/display fails", both boot WIMs
were instrumented identically with `probe-winpe-diskpart.py`: `winpeshl.ini`
runs `cmd.exe /c wmprobe.cmd`, which does `wpeinit`, then `diskpart`
(`select disk 1 / clean / create partition primary / format fs=ntfs quick /
assign C`) and writes `C:\WMPROBE.TXT`. The WIM is re-captured with
`wimlib-imagex capture --boot`, because a capture **without** `--boot`
(Boot Index 0) is rejected by bootmgr with a Recovery screen
`\windows\system32\boot\winload.efi  0xc0000487` at +67 s (measured, discarded).

| Probe WIM | Boot Index | After BDS | Target `IdbDisk` |
| --- | --- | --- | --- |
| nano11 25H2 `boot.wim` image 1 | 1 | TianoCore logo from +36 s through +306 s; no cmd/diskpart window | **no write** (store 72 KiB) |
| tiny10 19044 `boot.wim` image 2 | 1 | `Microsoft DiskPart version 10.0.19041.964` console at +153 s | **4.3 MB by +634 s** (clean/create/format ran) |

The control proves the instrumentation works: the same `winpeshl.ini`, cmd,
`wpeinit` and `diskpart` run and write the target. The 25H2 WinPE never starts
user mode within 5 minutes on the same machine, so the failure is **before
WinPE user mode in the 25H2 kernel/handoff path** — not a Setup UI or display
defect, and not a missing disk. Evidence:
`results/2026-11-30-winpe-diskpart-probe.json`,
`results/2026-11-30-winpe-probe-25h2.png`,
`results/2026-11-30-winpe-probe-tiny10.png`.

## UEFI FAT ESP install control (2026-11-30)

The same medium with tiny10's full tree (both `boot.wim` and `install.esd`) and
an EnterpriseS answer file (`Autounattend-tiny10-uEFI-FAT.xml`, `/IMAGE/INDEX 1`,
DiskID 1) proves the path end to end: at +200 s Setup is starting, at +440 s the
answer file's `reg.exe` RunSynchronous commands run, at +620 s the
"Installing Windows" page appears and at +740 s **"Copying Windows files (0%)"**
while the target IdbDisk store grows 72 KiB → 1.4 MB (1.5 MB by +951 s). Stopped
at 16.4 min to free the Chromium slot; the full apply/first boot was not
repeated here (the readable-ISO run measured 2 h 06 min for this image under
1 vCPU). So the UEFI FAT-ESP path boots, configures the disk and starts apply;
only the 25H2 WinPE stops it for nano11.
`results/2026-11-30-tiny10-uefi-fat-install.json`.

## Limits

- The media image is held in guest memory; with 2048 MiB of guest RAM the
  browser process needs roughly 6 GB. Host free space must cover the 40 GiB
  sparse IdbDisk (written chunks only, ~8–9 GB for nano11).
- **The post-handoff boot is the current blocker.** Bootmgr reads the whole WIM
  in under a minute (see above), winload starts (the driver-error probe proves
  it), but the real WinPE has not painted a frame or written to the target
  IdbDisk inside 15 minutes on q35 (1 and 2 vCPU) — see the install section.
- No TPM 2.0 and no Secure Boot in this run. The answer file sets
  `BypassTPMCheck`, `BypassSecureBootCheck`, `BypassRAMCheck` and
  `BypassCPUCheck`; a Secure Boot/TPM proof is separate work.

## Host-side apply + IndexedDB preload (2026-12-01)

DISM inside the emulated WinPE was measured at "Applying image 3.0%" after
~10 minutes of apply on 1 vCPU, so a full 6.5 GiB apply would run for many
hours. The file copy is therefore done on the host and only the *boot* stays in
the guest:

1. `wimlib-imagex apply install.esd 1` into a fresh 8 GiB NTFS (`mkntfs`), then
   `truncate` + `ntfsresize` grow it to 15 GiB so first-boot pagefiles fit.
2. `sfdisk` writes an MBR image (16 GiB disk, 6.9 GB allocated): partition 1 is
   100 MiB type **0xEF** FAT32 (`mkfs.vfat`) seeded with
   `efi\boot\bootx64.efi` from the ISO, partition 2 is type 0x07 NTFS with the
   applied filesystem at LBA 206848 (101 MiB, 1 MiB aligned).
3. `preload-disk.mjs` starts the lab server on the port the later runs reuse
   (`--port 4310`), streams `/wm-disk.img` with 1 MiB HTTP Range requests into
   IndexedDB database `v64-disk:<name>` (store `chunks`, keyPath `index`,
   1 MiB records) — exactly `IdbDisk`'s contract — and skips all-zero chunks.
   Measured: 16 384 chunks scanned, **7 057 stored (7 057 MiB)** in 194 s,
   MBR 0x55AA + type bytes 0xEF/0x07, FAT32 signature and NTFS OEM id all
   read back in the page and again from a **fresh browser context**.
   Chromium keeps that data in `http_127.0.0.1_4310.indexeddb.blob` (7 014
   files, 3.77 GB apparent), i.e. the store packs the 1 MiB values; every
   structure checked read back correctly and the guest read/wrote the volume.
4. Phase 1 boots the **tiny10 19044 WinPE** from a trimmed 731 MB FAT media
   (`--exclude sources/install.esd`, no Setup, no DISM) into the WinPE
   `--cmd` entry script. It cannot re-letter the ESP: diskpart refuses an MBR
   type-0xEF volume ("not supported on non-OEM partitions"), so the first
   version's `assign letter=S` silently did nothing and `bcdboot` exited 87
   printing its usage. The script now finds the volumes by content — Windows
   by `Windows\System32\winload.efi`, ESP by `efi\boot\bootx64.efi`, skipping
   the media on C: — and runs `bcdboot <Windows> /s <ESP> /f UEFI`:
   **23 files, 10 539 640 bytes copied, BCD 20 480 bytes** at +290 s inside
   the script.
5. Phase 2 boots with `--no-media`: the target `IdbDisk` becomes `hda` and
   OVMF prints `BdsDxe: starting Boot0001 "UEFI v86 ATA HD"` from its ESP.
   The 19044 boot manager substituted on the ESP then reads the BCD and the
   NTFS volume: it draws the boot error UI `0xc0000428` "The digital signature
   for this file couldn't be verified" (canvas at +136 s). That screen only
   appears after bootmgr has located and loaded `winload.efi`, so the
   preloaded GPT/MBR layout, ESP, BCD and NTFS read path are proven end to end.

The 25H2 `winload.efi` in the applied image is unmodified: its Authenticode
SHA-256 (`752cc686…)` computed from the ESD file equals the digest inside its
PKCS#7 `SpcIndirectDataContent`, signed by `CN=Microsoft Windows` /
`CN=Microsoft Windows Production PCA 2011`. So `0xc0000428` is boot policy,
not a patched file.

### File integrity is proven, so the remaining failure is boot policy

The trimmed WinPE has no `certutil` and no PowerShell, so `winpe/hash256.c`
(own SHA-256, only kernel32) is compiled with
`zig cc -target x86_64-windows-gnu` and injected as
`%SYSTEMROOT%\System32\hash256.exe` (`build-dism-bootwim.py --add`). The same
C code, built natively, reproduces `sha256sum` on a 3.2 MB and a 421 MB file.
Hashed inside the guest against the ESD copies:

| File | Guest hash (bytes) | ESD hash |
| --- | --- | --- |
| `\Windows\System32\winload.efi` | `c7986d85…4712` (3 265 376) | `c7986d85…4712` |
| `\Windows\System32\ntoskrnl.exe` | `6975ad86…ebf` (12 953 032) | `6975ad86…ebf` |
| ESP `\EFI\Microsoft\Boot\bootmgfw.efi` | `7dda1f26…e4f` (2 855 368) | written by bcdboot |

So the host apply, `ntfsresize`, the 1 MiB chunk preload and the guest NTFS
read path are byte-exact for the two files that decide the boot. Corruption is
excluded.

### What actually stops the 25H2 boot today (measured matrix)

| Boot manager on the ESP | BCD | Result |
| --- | --- | --- |
| image 25H2 (2 855 368 B, 2025-08-27) | bcdboot default | canvas stays on `BdsDxe`, identical frames +181 s…+721 s, CPU still executing |
| 19044 (1 558 864 B) | bcdboot default | bootmgr draws recovery **`0xc0000428`** by +136 s |
| 25H2 | `hypervisorlaunchtype off` | same `0xc0000428` screen by +136 s |
| 19044 or 25H2 | `nointegritychecks on` + `testsigning on` | hangs on the `BdsDxe` frame, no boot UI |

- The recovery screen itself is the proof that the preloaded disk boots: it is
  painted only after bootmgr read the BCD, resolved the Windows volume and
  loaded `winload.efi` from the preloaded NTFS.
- The image's BCD template carries `{hypervisorsettings}` with
  `hypervisordebugtype Serial` / `hypervisordebugport 1` /
  `hypervisorbaudrate 115200`; v64 has no VMX/SVM. Turning the hypervisor
  launch off changes the 25H2 boot manager from a silent hang to the drawn
  error screen, so the requested hypervisor is one real hang path.
- The image's own boot manager also stalls when the 25H2 WinPE media is booted
  (same `BdsDxe` frame; the earlier boot-debug capture shows 100 repetitions of
  `BD: Boot Debugger Initialized` with binary blocks and no repeated `BdsDxe`
  line).
- `0xc0000428` is not explained by the wall clock: `run-fat.mjs --faketime
  2025-09-01T00:00:00Z` (WinPE prints `Mon 09/01/2025 0:02:23.74`, so the
  offset reaches the emulated RTC) still produces `0xc0000428` with the 25H2
  image. The ESD `winload.efi` is unmodified and signed by
  `CN=Microsoft Windows` / `Production PCA 2011` (leaf notAfter 2026-06-17,
  PCA notAfter 2026-10-19; the 19044 files’ leaf expired 2021 yet still boot).
- The last two runs used a letter-based BCD (`device partition=E:`,
  `{bootmgr} partition=D:`) because `bcdboot` ran in WinPE; both disk signature
  and NTFS geometry checked out (`f14acc31`, 31 457 272 sectors), and bootmgr
  reached the file, so a letter reference alone is not the signature failure.

The diagnostic WinPE entry scripts are kept in `winpe/` for provenance
(`swap-bootmgr.cmd`, `bcd-nocheck.cmd`, `nocheck2.cmd`, `restore-default.cmd`,
`clock.cmd`, `hashcheck.cmd`); each is selected with
`build-dism-bootwim.py --cmd FILE`. `hash256.exe` is not committed: build it
with `zig cc -target x86_64-windows-gnu -O2 -o hash256.exe hash256.c` and add it
with `--add winpe/hash256.exe:/Windows/System32/hash256.exe`.

### 25H2 BIOS boot debug (2026-12-02)

The 25H2 image was rebuilt (host apply of `install.esd` index 1 into a 12 GiB
NTFS, preload at chunk 1, MBR with the active NTFS partition) and given the
BIOS boot files plus COM1 boot debug (`winpe/bios-boot-debug.cmd`:
`bootdebug on`, `debug on`, `debugtype Serial`, `debugport 1`,
`baudrate 115200` on `{bootmgr}` and `{default}`). The serial capture over
~5 minutes contains, repeated 5 times:

- `\SystemRoot\system32\ntoskrnl.exe` (winload loading the kernel),
- `KDTARGET: Refreshing KD connection` (kernel debug initialization),

inside 100 `BD: Boot Debugger Initialized` lines with a binary packet preamble.
So bootmgr **retries roughly every 60 s**: it loads winload, winload loads
`ntoskrnl.exe`, the kernel begins its debug initialization and the machine
resets before drawing anything. The earlier "winload jumps to 0xb00a20dc"
observation is the end of that cycle; the failure is in **25H2 kernel startup**,
not in the boot manager or the loader handoff (the same boot manager and a
19044 winload/kernel boot on this disk and firmware).

The boundary was then narrowed with four more measured runs on the rebuilt
25H2 image:

| Probe | Result |
| --- | --- |
| `bootlog on`, `debug off` (no KD loop), one boot, then `\Windows\ntbtlog.txt` read from WinPE | **file absent** — the kernel dies before the driver-loading phase |
| 3072 MiB guest RAM (the crash EIP `0xb00a20dc` would then be real RAM) | identical: logo + reset loop |
| `cpuFeatures: x86-64-v2` (no AVX/XSAVE) | identical |
| `cpuFeatures: x86-64-v1` (no SSE4.2, so the CPU check cannot pass) | identical reset; the capture caught `SeaBIOS … Booting from Hard Disk…` mid-cycle, i.e. the **reboot loop** itself (`results/2026-12-02-25h2-reboot-loop.png`) |

So the 25H2 kernel starts (winload loads `ntoskrnl.exe`, kernel debug
initializes) and resets **before the driver phase**, independent of RAM size
and of AVX/XSAVE; the reboot loop is visible both in the serial debug (5
kernel loads per ~5 min) and on screen. The same boot manager, loader and disk
boot a 19044 kernel to the desktop, so the failure is inside 25H2 kernel
startup. Remaining candidates: an early kernel feature path not covered by the
`x86-64-v1/v2/v3` switch (PCID/INVPCID, FSGSBASE, CET/IBT), a bugcheck that
triple-faults before it can draw, or the KD protocol decodes the stop code.

### Guest CPUID (2026-12-02)

`winpe/cpuid.c` (zig-built, injected with `build-dism-bootwim.py --add`, run
from WinPE) dumps the leaves the kernel sees. The emulated CPU reports
GenuineIntel, max basic leaf 0x16, max ext 0x80000008:

- leaf 1: `sse4_2=1 popcnt=1 cx16=1 xsave=1 osxsave=1 avx=1 fma=1 movbe=1
  rdrand=1`, `pcid=0 tsc_deadline=0 x2apic=0`;
- leaf 7/0: EBX `0x328` = `bmi1=1 bmi2=1 erms=1` only (`avx2=0`), ECX **`0`**
  (no `rdpid`, `umip`, `pku`, `ospke`, `gfni`, `vaes`), EDX `0x20000000`
  (`IA32_ARCH_CAPABILITIES=1`, `ibt=0`); `fsgsbase=0 smep=0 invpcid=0 smap=0
  sha=0 cet_ss=0`;
- leaf D: XSAVE state mask `7` (x87/SSE/AVX), area size 0x340, XCR0 size 0x340;
- 80000001: `lahf_sahf=1 prefetchw=0`, `nx=1 lm=1 rdtscp=0`;
- 80000008: physical 36 / virtual 48-bit.

So the 24H2+ baseline (SSE4.2, POPCNT, CMPXCHG16B, LAHF/SAHF) is satisfied, and
the *configurable* feature set is only SSE/AVX/BMI/MOVBE/XSAVE
(`x86-64-v1/v2/v3` or a custom name array) — `v2` (all of those off) still
crashed, so the reset is not in that set. `winpe/bios-no-vbs.cmd` then turns
the hypervisor/VSM launch and the isolated loader context off, because Windows
11 enables VBS by default and v64 has no VMX.

### VBS/hypervisor off: no change (2026-12-02)

`hypervisorlaunchtype off` + `vsmlaunchtype Off` + `isolatedcontext No` on the
BIOS BCD (Windows 11 enables VBS by default and v64 has no VMX) produced the
same static Windows logo, and a fresh `\Windows\ntbtlog.txt` was **again
absent** after that boot — the kernel still resets before the driver phase. So
the early hypervisor launch is not the reset either. The remaining untested
axes are the chipset/APIC path (i440fx vs q35), an instruction the core
advertises but does not implement (`erms`/`rdrand`/`movbe` are hard-coded, not
in the `cpu_features` table), or a bugcheck that triple-faults before it can
draw. Measured later the same day: with VBS off the guest no longer resets at
all — it stays on the logo for 15 minutes with zero resets (see the reset-reason
section), so the VBS-off BCD changed the crash path into a hang.

### Summary of the 25H2 kernel-startup boundary (2026-12-02)

Nine measured configurations, all with the same result — the Windows logo, then
a reset loop (SeaBIOS text visible mid-cycle), with `\Windows\ntbtlog.txt`
never written:

| Axis | Tried |
| --- | --- |
| firmware | OVMF (winload.efi rejected, `0xc0000428`) and SeaBIOS (kernel reset) |
| machine | q35/AHCI and i440fx/IDE+ACPI (2 vCPU) |
| RAM | 2048 and 3072 MiB |
| CPU feature level | default, `x86-64-v3`, `x86-64-v2`, `x86-64-v1` |
| hypervisor/VBS | default and `hypervisorlaunchtype off` + `vsmlaunchtype Off` + `isolatedcontext No` |
| debug | boot debug on (100 `BD:` lines, 5 kernel loads / 5 min) and off |

Meanwhile the identical boot manager, loader, disk and firmware boot a 19044
kernel to the Explorer desktop, so the difference is inside 25H2 kernel startup
before the driver phase. The remaining ways to make progress are tooling-heavy
rather than another BCD switch: a KD (kernel debugger) host on the serial link
to receive the bugcheck that precedes the reset, or an instruction/exception
trace inside v64's x86-64 core around the reset point.

**Open question, precisely:** an intact, Microsoft-signed 25H2 `winload.efi`
on a host-applied NTFS volume is rejected with `0xc0000428` by both the 25H2
and the 19044 boot manager under v64’s OVMF, and the testsigning/no-integrity
path hangs inside v64 itself. Next candidates: a GPT layout with GUID device
references, a newer boot manager/boot files (post-2026 signature), and
capturing the boot manager’s exact faulting instruction.

## Boot-verification investigation (second pass, 2026-12-01)

Question: the preloaded disk boots to bootmgr, which reports `0xc0000428`
("The digital signature for this file couldn't be verified") for winload. Is
that the 25H2 file, the NTFS volume, the time, the VBS/hypervisor settings, or
the boot manager?

### The image and the disk are byte-exact

Hashed inside the guest (`hash256.exe`, SHA-256 verified against `sha256sum`
on the host) against the ESD copies:

| File | Guest hash | ESD hash | Bytes |
| --- | --- | --- | --- |
| `\Windows\System32\winload.efi` | `c7986d85…` | `c7986d85…` | 3 265 376 |
| `\Windows\System32\ntoskrnl.exe` | `6975ad86…` | `6975ad86…` | 12 953 032 |
| `\Windows\Boot\EFI\bootmgfw.efi` | `d8ee3eb9…` | `d8ee3eb9…` | 2 855 368 |
| `\Windows\Boot\EFI\bootmgr.efi` | `522a918a…` | `522a918a…` | 2 837 416 |

The guest's FAT32 write path is also exact: a 10 846 032-byte
`ntoskrnl.exe` and the 3 265 376-byte `winload.efi` were copied to the ESP and
read back with identical hashes. So neither the host apply, the 1 MiB
IndexedDB preload, the guest NTFS driver nor the guest FAT driver changes a
byte.

### Windows' own verifier trusts the file bootmgr rejects

`verifytrust.exe` (zig-built, `WinVerifyTrust` with
`WINTRUST_ACTION_GENERIC_VERIFY_V2`, cache-only, no revocation) run inside the
WinPE:

| File | Status |
| --- | --- |
| `X:\Windows\System32\kernel32.dll` (baseline) | `0x00000000` |
| `E:\Windows\System32\winload.efi` (the rejected file) | `0x00000000` |
| `E:\Windows\System32\ntoskrnl.exe` | `0x00000000` |
| ESP `\EFI\Microsoft\Boot\bootmgfw.efi` | **`0x800b0100` (no signature)** |

The guest's trust/crypto path works, and the loader that bootmgr refuses is
trusted by Windows' own verifier.

### bcdboot writes a *different* boot manager than the image contains

The ESP holds `7dda1f26…` (2 855 368 bytes) for both
`\EFI\Boot\bootx64.efi` and `\EFI\Microsoft\Boot\bootmgfw.efi`, while the
image's own `\Windows\Boot\EFI\bootmgfw.efi` is `d8ee3eb9…`. `bootmgr.efi` is
copied verbatim. The written file is a different PE build (timestamp
`0x7144bcd3` = 2024-09-17, `SizeOfImage` 1.8 MiB, `e_lfanew` 232) than the
image's (2023-06-16, 3.1 MiB, `e_lfanew` 240), and WinVerifyTrust reports it
unsigned. Which file bcdboot substitutes, and why, is not explained yet.

### Boot matrix (every row measured)

| # | Layout | Boot manager on ESP | Loader | BCD | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | MBR | bcdboot-written (`7dda1f26`) | NTFS winload | default | silent hang on `BdsDxe` |
| 2 | MBR | 19044 (`X:\Windows\Boot\EFI`) | NTFS winload | default | `0xc0000428` at +136 s |
| 3 | MBR | 25H2 (`7dda1f26`) | NTFS winload | hypervisor off | `0xc0000428` at +136 s |
| 4 | MBR | 19044 | **ESP** winload copy | default | `0xc0000428` |
| 5 | MBR | 19044 | **ESP** 19044 winload copy | default | `0xc0000428` |
| 6 | MBR | either | — | `nointegritychecks`+`testsigning` (± hypervisor off) | silent hang on `BdsDxe` |
| 7 | MBR | 25H2 | NTFS winload | clock 2025-09-01 | `0xc0000428` |
| 8 | MBR | 25H2 | NTFS winload | hypervisor/VSM/isolation off | `0xc0000428` |
| 9 | GPT | bcdboot-written | NTFS winload | default | silent hang on `BdsDxe` |
| 10 | GPT | bcdboot-written | NTFS winload | hypervisor/VSM/isolation off | silent hang on `BdsDxe` |

The clock offset was verified to reach the guest: the WinPE printed
`CLOCK-AT-LAUNCH Mon 09/01/2025 0:02:23.74` under `--faketime`.

GPT was produced in place with `gpt-chunks.py` over the same partition
offsets (protective MBR, primary/backup headers and entry CRCs, ESP type
`C12A7328…`, data type `EBD0A0A2…`); the two 1 MiB chunks were written back
with `patch-idb-chunks.mjs` and verified on read-back. On GPT the ESP gets no
automatic letter (diskpart *can* assign one; the "non-OEM partition" refusal is
MBR-specific), and bcdboot's `{default}`/`{bootmgr}` entries display the same
`partition=D:`/`partition=S:` form (bcdedit renders the stored device
reference as a letter either way).

### What is excluded, and what is left

Excluded by measurement: apply/preload/FAT/NTFS corruption, certificate
validity and wall clock, VBS isolation, hypervisor launch as the *signature*
failure (it explains the silent hang: with `hypervisorlaunchtype off` the same
boot manager paints the error screen instead), GPT vs MBR, and the 25H2 file
specifically (the 19044 loader fails the same way).

What remains: **bootmgr's own image verification fails under v64 for a
partition-based OS loader.** The same 19044 loader boots from a ramdisk WIM
minutes earlier, and Windows' verifier trusts the files. Enabling
`nointegritychecks`/`testsigning` does not reach a boot screen either, so v64
cannot currently complete a partition-based Windows bootmgr handoff. That is
now the single open question for Windows 11 25H2 (and for a preloaded Windows
install in general); it is in the boot manager/emulator interaction, not in the
image, the disk or the preload pipeline.

## BIOS (SeaBIOS) pivot (2026-12-01)

The repo's own notes record that the previously working installed-Windows
desktop ran under **SeaBIOS** (`experiments/windows/smp/README.md`,
"Firmware | SeaBIOS"), so UEFI partition boot was never the proven path. The
25H2 image ships the BIOS loader too: `\Windows\Boot\PCAT\bootmgr` and
`\Windows\System32\winload.exe`.

PATH to the first BIOS boot:

1. `mbr-chunk.py` returns the disk to an MBR over the same offsets with the
   NTFS partition **active** (p1 stays the unused 0xEF ESP, p2 is 0x80/0x07);
   the stale GPT backup in the last MiB is zeroed.
2. WinPE (`winpe/bios-boot.cmd`): `bootsect /nt60 <NTFS>: /mbr` writes the
   Windows MBR/VBR code, `bcdboot <Windows> /s <NTFS>: /f BIOS` writes
   `\boot\bootmgr` + `\Boot\BCD`; the entry reads
   `Windows 11` / `\Windows\system32\winload.exe`.
3. Boot `--no-media --bios` (SeaBIOS; q35 keeps ACPI on).

First result: SeaBIOS printed `Booting from Hard Disk...` then the Microsoft
MBR message `A disk read error occurred`, identically on q35/AHCI and
i440fx/IDE and with correct partition CHS fields. **The cause was the NTFS
BPB: `mkntfs` had written `hidden sectors = 0`** because the filesystem was
formatted standalone, and the Windows VBR locates the volume through that
field. Patching bytes 0x1C–0x1F of the NTFS boot sector (chunk 101) from 0 to
**206848** (the real partition LBA) fixed the chain.

With the BPB fixed, SeaBIOS → MBR → VBR → `bootmgr` → **the Windows boot logo
(1024×768, the four blue squares) appears at +201 s**. On this path the BIOS
boot manager **accepts `winload.exe`** — no `0xc0000428` — so the UEFI loader
verification failure is UEFI-specific.

The BIOS boot then stalls: the logo stays static for 8+ minutes while the CPU
keeps executing, and even with `{bootmgr} displaybootmenu Yes` +
`{default} sos on` + `bootlog on` the boot menu never paints and no driver
names appear. The boot manager is therefore stuck very early, before it
enumerates the BCD, and only on the `IdbDisk` (the WinPE boot manager reads a
423 MB WIM from the *memory* media in under a minute on the same emulator, and
Windows' own drivers read and write the `IdbDisk` correctly). Next probes:
COM1 boot debug for the BIOS boot manager, CPU EIP sampling at the stall, or a
synchronous read cache in `IdbDisk` to test the disk-read timing hypothesis.

### The boot manager can load and run an application from this disk

To separate "the boot manager or disk is broken" from "winload is broken", the
ISO's `\boot\memtest.exe` (1.2 MB) was put on the media
(`build-fat-media.py --put memtest.exe:boot/memtest.exe`), copied into the
volume's `\boot` by WinPE, and `{default}` was pointed at
`\boot\memtest.exe`. Booting SeaBIOS then runs the **Windows Memory
Diagnostics Tool**: its full screen (1024×768, `Running test pass 1 of 2: 20%
complete`, `No problems have been detected yet`) is painted and the progress
advances, with the CPU's linear IP advancing normally (`0x982295` →
`0x9822a1`) instead of the fixed `0xb00a20dc`.

So the BIOS boot manager, its BCD read, the volume reads, the AppImage load,
its verification and the jump all work on this `IdbDisk`. The wild jump is
specific to **25H2's `winload.exe`** (and its UEFI `winload.efi` counterpart is
the file the UEFI boot manager rejects), i.e. the remaining blocker is the
25H2 loader/kernel under v64 — not the pipeline, the disk, the BCD or the boot
manager. Windows 10 19044 images are the class that booted to a desktop in an
earlier session; re-running this pipeline for 19044 needs ~7.8 GB for the
applied image plus ~7 GB for the preload, which the host did not have free at
this point.

### CPU state at the stall

`run-fat.mjs` now also records the v64 CPU's `instruction_pointer` and
`segment_offsets[1]` per checkpoint. At the stall the EIP is **constant**
(`0xb00a20dc`, CS base 0) across more than 100 s while
`instruction_counter` keeps changing, i.e. the CPU is spinning/halted at a
fixed address rather than waiting on a slow disk read. `0xb00a20dc` is
2.75 GiB, outside the 2 GiB guest RAM, so the reported address is either a
JIT/MMIO artifact or a bad jump; the precise interpretation is open.

State left in the profile: MBR with active NTFS, UEFI ESP still present,
`\boot` BIOS files + BCD (sos/bootlog/displaybootmenu on), NTFS BPB hidden
sectors = 206848. Evidence: `results/2026-12-01-bios-*.png`.

## Windows 10 LTSC boots from the preloaded disk (2026-12-01)

After establishing that 25H2's loader is the blocker, the same pipeline was run
with a 19044-class image — tiny10's `install.esd` index 1, "Windows 10
Enterprise LTSC 2021", the class that reached a desktop in an earlier session.

1. `mkntfs -Q -F -L LTSC -p 2048` on a 12 GiB image. `-Q` matters: without it
   mkntfs zero-fills the whole volume (it filled a 115 GB host disk in this
   session) while `-Q` leaves the image sparse (63 MB allocated). `-p 2048`
   writes the real partition start into the VBR hidden-sectors field.
2. `wimlib-imagex apply` of index 1 into the mounted image: 7.6 GB allocated,
   4.5 GB free in the volume.
3. `preload-disk.mjs --at-chunk 1`: 12 288 chunks scanned, **8 202 stored
   (8.2 GB) in 356 s**; chunk 0 is the MBR from `mbr-chunk.py` (single active
   NTFS partition at LBA 2048, correct CHS, signature f14acc31).
4. WinPE `bios-boot.cmd`: `bootsect /nt60 <vol>: /mbr` +
   `bcdboot <Windows> /s <vol>: /f BIOS` → `{default}` "Windows 10" →
   `\Windows\system32\winload.exe`.
5. Boot `--no-media --bios --machine q35 --cpus 1 --mem 2048`: **Windows 10
   boots from the preloaded disk** — bootmgr → the Windows logo with an
   animating spinner (+201 s) → "Starting services" (+13 min) →
   "Getting ready" (+24 min). The 30-minute run window then stopped the
   machine mid-OOBE, and the next boot showed setup's dialog "The computer
   restarted unexpectedly or encountered an unexpected error".
6. Recovery: the offline SYSTEM hive had
   `Setup\Status\ChildCompletion\setup.exe = 1`; `winpe/fix-oobe.cmd` sets it
   (and `oobe.exe`) to **3**, the documented way to let setup continue, and
   the machine was rebooted.

7. OOBE then reached its **region/language screen** ("Hi there — Let's get a
   few basic things out of the way", country `United States`, language
   `English (United States)`, keyboard `US`, time zone `(UTC-08:00) Pacific
   Time`, focused **Next**) after ~49 min on 2 vCPUs. Interactive input is
   slow at this speed, so the repo's proven OOBE completion path
   (`experiments/windows/oobe/skip.cmd`: local admin `wm` +
   `Setup\SetupType/SystemSetupInProgress/OOBEInProgress` +
   `Status\ChildCompletion` + `OOBE\SkipMachineOOBE/SkipUserOOBE` + Winlogon
   autologon) was prepared:
   - `unattend-oobe.xml` (the oobeSystem answer file from the same directory)
     copied to `\Windows\Panther\unattend.xml` and
     `\Windows\System32\Sysprep\unattend.xml`;
   - `oobe-skip.cmd` copied to the volume root for an OOBE `Shift+F10`
     console if the answer file is not consumed.

   `winpe/install-oobe-skip.cmd` performs both copies.
8. OOBE did **not** consume the answer file from `Panther`/`Sysprep`, so the
   skip script ran from the OOBE console instead: `run-fat.mjs --scancodes
   1150=42,68,196,170` (Shift+F10) then `--type 1260=C:\oobe-skip.cmd` and
   `--type 1420=shutdown /r /t 0`. The console is SYSTEM, the command ran
   (`net user wm` created the account; `HKLM\SYSTEM\Setup` then reported
   `OOBEInProgress 0x0`, `SetupType 0x0`, `SystemSetupInProgress 0x0`) and the
   machine rebooted. Note the drive letters differ from WinPE: the installed
   OS's system volume is `C:`, not WinPE's `D:`.
9. After the reboot the first logon ran through "Just a moment…" and
   "Almost there" before the screen went black at the end of the run window.
10. With `NoLockScreen=1` and `AutoAdminLogon` (with the machine's own name,
    `DESKTOP-0F339P9`) written offline, the next boot showed the **Windows 10
    sign-in screen with `wm`**; typing the password with
    `--type 560=Wm2026Lab#` produced **"Welcome"** and then the **Explorer
    desktop** (wallpaper, This PC / Recycle Bin / Control Panel icons, taskbar
    with Start, search and the clock). That is a full Windows 10 user session
    from the host-applied, IndexedDB-preloaded disk — no installer ran in the
    browser.
11. **Mouse input works.** The page had no mouse at all; `V64Machine`
    `sendMouseDelta`/`sendMouseClick` now drive v64's PS/2 mouse over the
    device bus (`mouse-delta`, `mouse-click` with the PS/2 bit order
    `left | right << 1 | middle << 2`), and `ps2-mouse.ts` tracks a virtual
    guest cursor (Windows starts at the display centre) and forwards real
    pointer events. Clicking the desktop with `run-fat.mjs --click
    1250=512,384,right` then `--click 1420=300,600,left` opened a real
    Notepad window, and the arrow/I-beam cursor is visible in the screenshot.
    Windows pointer acceleration makes absolute targeting approximate
    (a 600,300 move landed near 672,543); disabling "Enhance pointer
    precision" in the guest is the follow-up for precise automation.
    `results/2026-12-02-ltsc-mouse-click.png`.
12. **vCPU count does not change the boot time.** After fixing the page's
    silent `?cpus=` clamp to 2 (`windows-demo.ts`), the same image booted with
    4 vCPUs (SMP JIT) to the sign-in at ~+421 s and the desktop at ~+1022 s,
    against ~+423 s / ~+1023 s with 2 vCPUs. Windows boots fine on 4 CPUs; the
    remaining wall clock is v64's execution of a largely serial boot path, not
    host parallelism, so more vCPUs should be an in-guest throughput choice,
    not a boot-time optimisation.
13. With the coalesced `IdbDisk` write path (ADR-0007 revision: dirty-chunk
    cache, 11.7 → 311 MB/s on the measured stream), the same disk boots to the
    sign-in screen at ~+423 s (previously ~+451–481 s) and the typed password
    still reaches the **desktop** (icons, taskbar, clock). The cache does not
    change the on-disk format, so the preloaded image and the dump/patch tools
    are unaffected.
12. The next boot reached the **Windows 10 lock screen** (beach wallpaper,
    clock 11:59, "Tuesday, December 1"), i.e. the installed OS boots to its
    logon UI from the preloaded disk. The disk keeps growing during the first
    logon (5.7 → 6.3 GB of blobs), so the black phases are profile work, not a
    hang. Note `run-fat.mjs --scancodes` needs make+break pairs (Space is
    `57,185`); a make-only code does not dismiss the lock screen.

Evidence: `results/2026-12-01-ltsc-boot-logo.png`,
`...-starting-services.png`, `...-getting-ready.png`,
`...-oobe-childcompletion-fix.png`, `...-oobe-region.png`.

## 25H2: the kernel bugchecks with 0x5C, and the reset deadlocks (2026-12-02)

The earlier "nine configurations" table conflated two different outcomes. With the
**default CPU feature set** the 25H2 kernel does not reset on its own and does not
die in the loader: it runs for ~6-7 minutes after the logo, then **bugchecks**, and
the post-bugcheck reset path never completes, so the screen stays on the logo.

### What the guest is doing at the hang

`run-fat --no-jit` (interpreter execution, `V64BootSpec.disableJit`) plus the
diagnostic wasm exports (`WM-LONG-RIP`, `WM-CAPTURE-STACK`, `WM-READ-VIRT`) show a
stable five-instruction spin and a HIGH_LEVEL context:

| Measurement | Value |
| --- | --- |
| RIP loop (unique) | kernel base + `0x5420dc`, `0x5420e2`, `0x5420e7`, `0x5420f2`, `0x5420f8` |
| CPU state | CPL 0, **EFlags 0x46 (IF=0)**, **APIC TPR 0xF0** (HIGH_LEVEL), CR3 0x1aa000 |
| APIC/PIC | no IRR/ISR, PIC masked; ACPI PM1_STS 1, PM1_EN 0, SCI disabled |
| guest stack | return address kernel base + `0x5aeace`, inside the kernel bugcheck body |

The loop is ntoskrnl's HAL wait (`RVA 0x5420d0`): it compares
`KiBugCheckData[0]` and a power-request global (`RVA 0xfc1608`) and, only when
both are set, reads the ACPI PM1 status and calls the sleep-state routine. The
stack's return address (`0x5aeace`) is the bugcheck body's reset-retry loop
(`rax = [0x140e00818]; call rax; jmp`) - i.e. the kernel wants to reset and the
HAL routine never returns.

### The bugcheck code

`KiBugCheckData` (ntoskrnl export, RVA `0xf45f20`) read from guest memory via
`WM-READ-VIRT` after deriving the KASLR base from the RIP ring:

```
kernel base=0xfffff80774080000
KiBugCheckData [0x5c, 0x110, 0x5250631, 0x14, 0xffffffffc0000001]
```

- **Bugcheck 0x5C = HAL_INITIALIZATION_FAILED**
- P1 = `0x110` (the failing HAL initialization step)
- P2 = `0x05250631`, P3 = `0x14`
- P4 = `0xC0000001` (**STATUS_UNSUCCESSFUL**)

The same read verifies the base and the translation: `base + 0x0` returns the PE
header (`4d5a9000...`) and `base + 0x5420dc` returns exactly the loop bytes seen
in the disassembly (`393d3e3ea0006689...`).

Static follow-up in the extracted 25H2 `ntoskrnl.exe` (sha of the image is not
committed; it comes from `sources/install.esd` index 1): the only
`KeBugCheckEx(0x5C, 0x110, ...)` sites are at RVA `0x5444f8` and `0x5447bd`, and
both report the status of `RVA 0x544a90`. That routine builds a request for a
target processor (`gs:0x1a4`, affinity `1 << apic`, message 0xd1) and dispatches
it to a device object at `RVA 0xfc2a50`; it returns `STATUS_UNSUCCESSFUL` in
this machine. The P4 status matches, so the failing HAL step is that device
request, not a CPU-feature check.

### Why there is no visible blue screen and no reboot

The bugcheck happens before the boot video driver can draw the stop screen (the
logo stays on screen; one run caught the VGA text-mode switch briefly). The
reset then deadlocks in the HAL at HIGH_LEVEL because the power-request flag
(`RVA 0xfc1608`) is never posted. With `debug on` the kernel instead waits in
its KD initialization handshake (5 ntoskrnl image-load packets, 5 `KDTARGET:
Refreshing KD connection` messages, then 550 identical 240-byte retry packets
over 14 minutes), so a real KD host is needed to see the stop outside v64.

### Next step

Identify the device object behind `RVA 0xfc2a50` (its `DriverObject->DriverName`)
and the request message, then either implement the missing behaviour in v64's
device model or fix the ACPI/PCI resource contract the HAL step needs. The
tooling for that probe is already in `run-fat.mjs` (`WM-READ-VIRT`).

Evidence: `results/2026-12-02-25h2-kibugcheck.txt`.

### The failing HAL step, narrowed further (2026-12-02, later)

The bugcheck parameters are reproducible across every boot and KASLR base
(`[0x5c, 0x110, 0x5250631, 0x14, 0xffffffffc0000001]`). `0x5C` is
HAL_INITIALIZATION_FAILED; the constant `0x05250631` appears as a literal only
at ntoskrnl RVA `0x537ee2`:

```
140537e8e  mov rbx, [0x140fc2a60]        ; the HAL object
140537e9f  call 0x14027a960              ; per-processor context of that object
140537ea7  mov rax, [rbx+0x68]           ; the object's callback
140537eab  call rax
140537eb2  r8d = eax                      ; status
140537eb5  test eax, eax
140537eb7  jns ok
140537eda  edx = 0x110                    ; P1
140537ee2  ecx = 0x5c                     ; bugcheck code
140537ee7  r8d = 0x5250631                ; P2, the literal tag
140537eed  [rsp+0x20] = status            ; P4
140537ef2  call KeBugCheckEx
```

Read from guest memory at the hang (`WM-READ-VIRT`, base derived from the RIP
ring), the object at RVA `0xfc2a60` is a pool allocation
(`0xfffff7b500001000` in one run): list-linked through `+0x0`/`+0x8` to the list
head at RVA `0xfc2a80`, per-CPU array inline at `+0x48` (stride `+0x50`), state
at `+0xb8`, flags at `+0xe0` (`0x1006007`/`0x1000007`), created by RVA
`0x5448b0`. Its callback (`[object+0x68]`) is RVA `0x55eaf0`, which sits in the
HAL timer/counter cluster: it probes `cpuid 0x80000001`, `0x80000000` and
`0x80000007`, reads `rdtsc`, and then calls RVA `0x55d6b0`.

The phase dispatcher is `HalInitSystem` at RVA `0x5387f0` (a switch on the phase
number). The failing call is reached from the phase `0xE` arm
(`0x538a52 → 0x538b07 → 0x537e60`), while the phase global (RVA `0xe0ff28`,
recorded as P3) is `0x14`, set at `0x539190` when the device creation at
`0x53829c` returns NULL.

**Negative experiment:** CPUID leaf `0x80000007` returned zeros (no invariant
TSC). Since v64's counter is fixed-rate, EDX bit 8 was advertised for one boot —
the bugcheck was byte-identical, so the flag is not the trigger; the change was
reverted.

**Open discrepancy (stated, not hidden):** disassembling RVA `0x55eaf0` shows it
returns only `0`, `0xC0000225` or `0xC000000D`, never the `0xC0000001` in P4.
Either the object's callback at failure time differs from the one read at the
hang, or the status is produced deeper in the per-CPU context path
(`0x14027a960` / the `+0x48` array). The next step is to log the callee and its
status *at the call* (`0x537eab`) from inside the guest — a small binary patch
of the dump's `ntoskrnl.exe`, or a probe of the object before the bugcheck —
rather than inferring it after the fact.

### Correction: the failing step is the HAL device lookup (2026-12-02, later still)

The previous subsection inferred the failing call from the bugcheck block at
RVA `0x537ee2`. A low-16-bit RIP watch (`WM-WATCH-RIP`, matching ntoskrnl RVA
`0x537eab`/`0x537eb0`, since every observed KASLR base is 64 KiB aligned) showed
that the call at `0x537eab` is **not** executed: the bugcheck block at
`0x537ed3` is shared and is entered from later in the same function.

Two jumps target it:

```
140537f68  call 0x140539098        ; the real failing call
140537f6d  r8d = eax
140537f70  test eax, eax
140537f72  js 0x140537ed3          ; -> bugcheck block (tag 0x5250631)
...
140537fa8  r8d = 0xc000009a
140537fae  jmp 0x140537ed3         ; allocation-failure arm
```

`0x140539098` is the HAL device-registry step. Its failure exit is explicit:

```
1405394fd  mov ebx, 0xc0000001    ; STATUS_UNSUCCESSFUL
140539502  mov eax, ebx
...
```

so `0xC0000001` in P4 is that return value (and the phase global is `0x14`),
which resolves the earlier discrepancy with the `0x55eaf0` disassembly.

Inside `0x140539098` the step searches the HAL object list (head at RVA
`0xfc2a80`) through RVA `0x5448b0` for entries with **id `0xb`** (with flags
`0x220`) and **id `0x8`** (with flags `0x60`/`0x6000`). When no entry matches it
sets phase `0x13`/`0x14` and returns STATUS_UNSUCCESSFUL.

Read at the hang, the list holds only three entries:

```
[{"idE4":5,"stateB8":2,"flagsE0":0x1006007},
 {"idE4":1,"stateB8":2,"flagsE0":2},
 {"idE4":7,"stateB8":2,"flagsE0":0x6873}]
```

**None has id `8` or `0xb`**, so the lookup can never succeed. The missing HAL
entries are the root cause of the 0x5C bugcheck; they are supposed to be created
during earlier HAL phases, and v64's ACPI/device enumeration does not produce
them.

Next step: find where entries with ids `8`/`0xb` are created (the `+0xe4` field
is copied from a descriptor at `[rdi+0x88]` in RVA `0x55d9c7`) and which earlier
phase skips them — then make v64's ACPI/PCI data satisfy that phase.

### Runtime audit of the HAL descriptor creator (2026-12-02)

A second `WM-WATCH-RIP` hook records every call to the descriptor creator at
ntoskrnl RVA `0x55d78c`, together with the descriptor id (`[rcx+0x88]`), and the
indirect call at `0x537eab`/`0x537eb0`.

**This corrects the earlier note** that the call at `0x537eab` is never
executed: the run-fat watch used to log only its first batch of hits, which
happened to be user-mode/low false positives, so the kernel hits were missed.
The call *does* execute (target `0x55eaf0`), returns `0`, and the failure is
strictly the id-`0xb` lookup described below.

Measured in one boot:

```
watch {rip: ...0x537eab, rax: 0x55eaf0, rbx: <entry>, rcx: <per-cpu ctx>}
watch {rip: ...0x537eb0, rax: 0x0}            -> the callback succeeds
watch {creator, id: 0x5}
watch {creator, id: 0x1}
watch {creator, id: 0x7}
```

So during the whole boot the HAL creates exactly three device entries (ids 5, 1,
7), the lookup for id `0xb` never finds a candidate, and **no creation with id
`0xb` (or `8`) is ever attempted**. The failing check is therefore not a
validation failure inside the creator: the corresponding descriptor builder is
simply never called in this environment.

Static audit of all 11 creator call sites shows descriptor ids 1, 5, 7, 8, 0xc
and 0xf; no caller sets id `0xb`. The id-8 timer descriptors are built only on a
Hyper-V path (CPUID `0x40000001` must be `Hv#1`, then `0x40000003` bits 1-3 and
`0x40000006` bit 9), which is inactive on bare metal too.

**Negative experiment:** clearing the hypervisor advertisement
(`VMWARE_HYPERVISOR_PORT = false`) changed nothing: identical bugcheck
`[0x5c, 0x110, 0x5250631, 0x14, 0xc0000001]`, identical list of three entries.
Reverted.

Next step: find which earlier HAL phase is supposed to build the id-`0xb`
descriptor (the two remaining builders, RVA `0x55df68`, set flag bit `0x200`
but leave the descriptor id zero, so they reject themselves) and what ACPI/PCI
data triggers it; then make v64 provide that data.

### Fix: enable the q35 HPET — the boot advances past the first 0x5C (2026-12-02)

v86's `hpet` setting is optional and the SDK never enabled it, so the q35
machine had no HPET device and no ACPI HPET table. Windows 11 24H2+ probes the
`HPET` table during HAL initialization; without it the HAL builds only three
device entries (ids 5, 1, 7) and the device lookup in `0x53829c` fails, which
drives bugcheck 0x5C with the tag/phase parameters.

`packages/v64/src/machine.ts` now passes `hpet: true` for `machineType: "q35"`
(QEMU's q35 always has one). Measured effect on the same 25H2 image:

| | before | after |
| --- | --- | --- |
| HAL device list | 3 entries (ids 5, 1, 7) | **7 entries** (ids 5, 1, 3, 3, 3, 7, 12) |
| bugcheck | `[0x5c, 0x110, 0x5250631, 0x14, 0xc0000001]` | `[0x5c, 0x110, <entry>, 0x19, 0xc0000001]` |
| failing site | device lookup (`0x53829c`) | device start loop (`0x537da0`), entry id 12 |

So the lookup problem is fixed by the HPET; the boot now fails later, starting
the id-12 device (`stateB8 0x46`, `flagsE0 0x2162993`). A RIP watch shows the
HPET block is mapped successfully (`0xfed00000, 0x400 ->
0xfffff7fc4000a000`), so the failing call is not the HPET start itself (or it
fails after mapping). The ACPI HPET table's GAS register width was also
corrected from 0 to 64 (QEMU/spec value); it had no measured effect on its own.

Next step: read the id-12 entry's start callback (`[entry+0x68]`) and the
status path that returns STATUS_UNSUCCESSFUL.

### The device-start 0x5C: entry callbacks and an unresolved watch gap (2026-12-02)

With the HPET fix the list holds seven entries. Their start callbacks (read from
`[entry+0x68]` at the hang) are:

| id | flags | callback RVA |
| --- | --- | --- |
| 5 | 0x1006007 | 0x55eaf0 |
| 1 | 0x2 | 0x55dcb0 |
| 3 (x3) | 0x170 / 0x2 | 0x55e3e0 (HPET start) |
| 7 | 0x6873 | 0x55e650 |
| 12 | 0x2162993 | 0x5462b0 (writes `[rcx+0x10/0x14]`, returns 0) |

The bugcheck's P2 is the id-12 entry and P4 is STATUS_UNSUCCESSFUL, but that
entry's callback returns zero by inspection, so the association needs runtime
confirmation. Two additional `WM-WATCH-RIP` points — the start-loop call/status
(`0x537deb`/`0x537df0`) and `KeBugCheckEx` (`0x4f9280`, recording the caller's
return address from `[rsp]`) — recorded **no kernel hits** even though the
bugcheck occurs. The earlier watches (`0x537eab`, `0x537eb0`, `0x55d78c`,
`0x55e40a`, `0x55e40f`) do fire, so the bugcheck path itself is not being
observed by the `run_long_instruction` hook; that instrument gap must be closed
before the failing callback can be named.

Next step: capture the bugcheck caller from the guest stack at the hang (the
4 KiB `WM-CAPTURE-STACK` dump already exists) or fix the watch so the bugcheck
path is covered, then disassemble the named callback.

### The device-start 0x5C is really a device *request* (2026-12-02)

Watching `KeBugCheckEx` (RVA `0x4f9280`) and recording the caller's return
address from `[rsp]` identified the bugcheck site exactly:

```
watch {rip: ...0x4f9280, rcx: 0x5c, rdx: 0x110, r8: <device>, r9: 0x19,
       rax: 0xffffffffc0000001, id: 0x...0x544519}
```

The return address is RVA **`0x544519`**, i.e. the call at `0x544514` inside
**`0x140544404`**, not the device-start loop. That function calls
**`0x140544a90(device, 0xd3, ...)`** at `0x5444dc`; the call returns
STATUS_UNSUCCESSFUL and the function bugchecks `0x5C(0x110, device, phase,
status)`.

`0x140544a90` is the HAL device-request helper: it resolves a processor
affinity (`KeFindFirstSetRightGroupAffinity`), builds a request, and invokes
the device's dispatch at **`[device+0xa8]`**. The device is `[0xfc2a50]` (the
entry `0x53829c` finds and stores — an id-3/HPET-class descriptor).

The earlier "start loop" hypothesis was wrong: the start-loop call is at
`0x537deb`, where no watch ever fired, and the device address in P2 was matched
to the id-12 list node by pool-address reuse, not by identity.

Next step: read `[device+0xa8]` for the id-3 entry (add it to the list dump)
and disassemble the handler's request path for message `0xd3` to find the
STATUS_UNSUCCESSFUL branch.

### The 0xd3 request path (2026-12-02, later)

The list dump now also reads `[entry+0xa8]` (the request dispatch the HAL uses
in `0x140544a90`) and watches the dispatch call (`0x544b6b`/`0x544b70`):

- `[entry+0xa8]` is zero for six of the seven entries; one is
  `0x55e7c0`;
- the dispatch call at `0x544b6b` never fires, so the failing request does not
  take the `[device+0xa8]` branch. `0x140544a90` tests `[device+0xe0]` bit 11
  first; when clear it goes to the `0x544b8d` path (no `+0xa8` call) and that
  is where the STATUS_UNSUCCESSFUL must come from.

So the remaining work is to disassemble the `0x544b8d` branch (message `0xd3`)
and identify the state it requires. The device in question is the entry
`0x53829c` stores at `[0xfc2a50]` (an id-3/HPET-class descriptor created after
the HPET fix).

### Full watch ring: the failing status is not from the watched inner calls (2026-12-02)

Dumping the whole watch ring (all 256 slots, `watch.json`) instead of the first
24 kernel hits shows that none of the inner calls in `0x140544a90` fire:

- `0x544b6b` (`[device+0xa8]`), `0x544c0e` (`0x14053e694`) and `0x544c74`
  (`[device+0x98]`) have no kernel hits at the real RVAs;
- the only real hits remain `0x537eab/0x537eb0`, `0x55d78c` (creator),
  `0x55e40a/0x55e40f` (HPET map) and `KeBugCheckEx` at `0x4f9280`, whose
  return address is `0x544519`.

So the STATUS_UNSUCCESSFUL comes from another branch of the long
`0x140544a90` (the `0x544cad` label is not a return; the function continues),
and the device `[0xfc2a50]` is the **id-3 fallback** that `0x53829c` matches
after the HPET fix. The originally required id-`0xb`/flags-`0x220` entry is
still not created anywhere; the HPET fix only enabled a fallback path that
fails later in this request.

Next step: dump `watch.json` (now written by run-fat) and add watches for the
remaining indirect calls and the final status store in `0x140544a90`, or
identify the ACPI object that would make the HAL create the id-`0xb` entry.

### Chronological watch: the status source is still inconsistent (2026-12-02)

`wm_watch_get` now returns newest-first (the 4096-slot ring may wrap), so the
hits around the bugcheck are reliable:

```
index 16  KeBugCheckEx  rcx=0x5c rdx=0x110 r8=<device> rax=0xc0000001 id=0x544519
index 17  0x5444a1 (return of the first request)  rax=0x0
index 18+ the same request's internals (all success, message 0xd1)
```

So the request immediately before the bugcheck succeeded, the second request
(`0x5444dc`, message 0xd3) has no return hit, and the flags test exists at
`0x5444e8`. In the code, `P4` is `r10d`, which is 0 after the first call,
`0xC00000BB` if the `0x50` flags test fails, or the second call's status — none
of which is `0xC0000001`. The observed `P4` therefore does not match any
visible assignment, so one assumption is still wrong (possibly the device flags
change between the test and the probe, or the second request is reached by a
path without the watched return).

Next step: watch `0x5444e8` (flags load), `0x5444f0` (branch) and `0x5444dc`
(second call) and also read `[0xfc2a68]` at the hang; that will show the exact
branch taken and the flags value.

### The 0xC0000001 is set at 0x5445b2 (device-state check) (2026-12-02)

The failure block at `0x5444f8` is not only reached from the early request
checks; two later jumps (`0x54453f`, `0x5445d9`) come from the success path.
Reading that path explains P4 exactly:

```
0x54451a  call 0x14028f6f0(device, 2, 0x2625a, ...)   ; wait/timeout
0x54453f  js 0x5444f8
...
0x544577  eax = [device+0xb8]        ; state
0x54457d  test al,0x10
0x54457f  je 0x5445b2                ; state bit 4 clear -> fail
0x544581  btr [device+0xe0],0xa      ; clear flag bit 10
0x544589  test [device+0xe0],0xf00
0x544593  je 0x5445b2                ; no flag bits 8-11 -> fail
0x5445a3  call 0x140546120(device, 0xd1, 0, 0)
0x5445a8  call 0x140544404           ; recurse
0x5445b2  r10d = 0xc0000001          ; <-- P4
0x5445bb  edx = 0x19                 ; the logged phase value
0x5445d9  js 0x5444f8
```

So the HAL fails because the primary device is not in the expected state
(`[device+0xb8] & 0x10 == 0`) or has lost its timer flags (`& 0xf00 == 0`),
not because a request returned the status. That resolves the P4 inconsistency:
the status is a literal at `0x5445b2`.

Runtime confirmation: `[0xfc2a68]` is **0** (the second, `0xd3` request is
skipped), and the HAL list's id-3 entries have state `0x6` — bit `0x10` is
clear. So the device passes the early `0x50` flags test, the `0x14028f6f0`
wait succeeds, and the post-wait state check at `0x54457d` fails, taking
`0x5445b2` and setting P4 = STATUS_UNSUCCESSFUL.

The request path that should set state bit `0x10` (`or [device+0xb8],0x10` at
`0x544cf2`) is not reached for this device. The id-3 fallback that `0x53829c`
selects after the HPET fix is not the device the HAL expects — the required
id-`0xb`/flags-`0x220` entry (never created) is the one whose state the HAL
would accept.

### What sets state bit 0x10 (2026-12-02)

Only three places set `[device+0xb8] & 0x10`:

| site | context |
| --- | --- |
| `0x544cf2` | the request path, but only after the `[device+0x98]` handler succeeds, which itself requires `0x10` already — circular |
| `0x7d7cd8` | pageable: after `0x1404d0b80(device)` returns a device, marks it |
| `0xa7b36e` | pageable: evaluates a device object (`0xa7b638`), which queries a registry/object value named **"Type"**, and marks the device when the returned flag is set |

So `0x10` is a **device-configuration flag** set by pageable ACPI/registry paths, not by the HPET request. The id-3 fallback that `0x53829c` selects after the HPET fix never passes through those paths, so the caller's post-wait check (`0x54457d`) fails and `P4` is the literal at `0x5445b2`.

The HAL expects a device created/marked by that configuration path — the still-missing id-`0xb`/flags-`0x220` entry. Reproducing it requires the ACPI object that drives `0xa7b638`/`0x1404d0b80`, which v64's namespace does not currently expose.

### The device-configuration path never runs (2026-12-02)

Watching both bit-`0x10` setters (`0x7d7cd8` after `0x1404d0b80`, and
`0xa7b36e` after the "Type" evaluation at `0xa7b638`) across a whole boot gave
**zero hits** (0 of 64 kernel hits at those RVAs). So the HAL never configures
any device during this boot: the device that would receive state bit `0x10`
is never created, and the later post-wait check at `0x54457d` cannot pass.

This is consistent with the missing id-`0xb`/flags-`0x220` entry: the device
list is built only from the id-1/3/5/7/12 descriptors, none of which the
configuration path touches.

At this point the 25H2 failure is a platform-data gap, not a single emulation
bug: the HAL expects a device created by an ACPI/registry configuration path
that v64's namespace does not drive. Further progress needs that object
identified (from ACPI.sys/HAL init) rather than more probing of the same
request path.

### Negative experiment: ACPI0007 processor devices (2026-12-02)

Replacing the DSDT's legacy `Processor()` objects with `Device(ACPI0007)`
(`_HID "ACPI0007"`, `_UID i`, `_STA 0x0F`) — the ACPI 6.0 form a modern HAL may
expect — changed nothing: the HAL list is identical (7 entries, ids 5/1/3/3/3/7/12,
same states) and the bugcheck is unchanged
`[0x5c, 0x110, <device>, 0x19, 0xc0000001]`. Reverted.

### Negative experiment: SeaBIOS-built ACPI tables (2026-12-03)

Skipping v86's `etc/acpi/{table-loader,tables,rsdp}` fw_cfg files (guarded by a
temporary `bios_acpi_tables` setting) so SeaBIOS's fallback builder would
produce its own namespace changed nothing observable: the HAL list is
identical (7 entries, ids 5/1/3/3/3/7/12, same states) and the bugcheck is the
same `[0x5c, 0x110, <device>, 0x19, 0xc0000001]`. Reverted (cpu.js and
machine.ts).

So the failing device/namespace is not an artifact of v86's hand-built tables
versus SeaBIOS's; both produce the same HAL device set.

### Negative experiment: power-button device (2026-12-03)

Adding QEMU's `Device(PWRB)` with `_HID "PNP0C0C"` to both DSDTs (the HAL list
is HAL-internal, but the namespace gap was worth ruling out) leaves the HAL
list (7 entries) and the device-state `0x5C` unchanged. Reverted.

### The HAL's ACPI table lookup never runs (2026-12-03)

Watching `0x55d650` (the HAL's signature-based ACPI table lookup used by the
HPET and watchdog builders) and its return gave **zero hits** in a whole boot.
So those builders are never invoked, which matches the creator audit: no id-8
entries are created, and the id-3 entries come from a different path.

This is consistent with the request-path failure being a platform-data
configuration gap rather than a missing table: the HAL never reaches the
table-driven device builders at all in this boot.

## Windows 11 24H2 reproduces the 25H2 HAL deadlock (2026-12-04)

A Windows 11 24H2 image (evaluation `install.wim` index 1, "Windows 11 Home",
26100-class) was host-applied and preloaded into a new IdbDisk to test whether
the 25H2 HAL failure is build-specific. **It is not: 24H2 deadlocks in the HAL
too.** Switching Windows 11 media therefore does not avoid the failure; the
missing platform object has to be provided (or understood) in v64.

### Getting a bootable 24H2 disk (two measured host-side pitfalls)

- **mkntfs writes a stub VBR.** The `mkntfs` NTFS boot sector contains only an
  error printer whose text is "This is not a bootable disk. Please insert a
  bootable floppy and press any key to try again ..." — that message in the
  24H2 screenshots is the *mkntfs stub*, not SeaBIOS. The real Windows VBR comes
  from `bootsect /nt60`; the working LTSC disk's VBR (dumped from its IdbDisk)
  was transplanted, after which the MBR → VBR chain runs.
- **A fresh mkntfs+wimlib volume still fails the real VBR with "A disk read
  error occurred".** With the real VBR, the LTSC MBR and correct hidden sectors
  (2048), a freshly mkntfs'd, host-applied 24H2 volume failed in the VBR on both
  q35/AHCI and i440fx/IDE, JIT and interpreter, while the working LTSC volume
  with the *same* MBR/VBR/partition geometry boots. Moving `bootmgr` to a low
  LBA (injecting the boot files before the WIM apply) did not help. Applying the
  24H2 WIM **over a copy of the working LTSC volume** — keeping its
  guest-written VBR, `\bootmgr`, `\Boot\BCD` and MFT — produced a bootable 24H2
  disk. The exact MFT property that makes the fresh volume unbootable is not
  yet isolated; the working volume's structure is the workaround.

Reused boot structure: MBR chunk 0 from the LTSC IdbDisk (single active NTFS
partition at LBA 2048, disk signature f14acc31), the LTSC disk's real VBR, its
`\bootmgr` and its `\Boot\BCD` (entry `\Windows\system32\winload.exe`).
`preload-disk.mjs --at-chunk 1` + `patch-idb-chunks.mjs --chunk 0`, then
`run-fat.mjs --no-media --bios --machine q35 --cpus 2`.

### Result

24H2 reaches the Windows logo and then deadlocks like 25H2:

- `TPR = 0xF0`, `IF = 0`, spinning in the HAL at a fixed address
  (`0xfffff804d0a420ec`), `CR0 = 0x80050031`, paging on, `CR3 = 0x1aa000`.
- The HAL watch hits are the same request/descriptor path as 25H2
  (low-16 `0x4e94/0x4e9f/0x4ea4/0x4de5/0x4dea/0xd78c`).
- **No `KeBugCheckEx` hit** (low-16 `0x9280`): 24H2 *hangs* in the HAL instead
  of raising 25H2's `0x5C` bugcheck.

Conclusion: the HAL device-configuration gap is a **Windows 11 24H2+ platform
issue in v64**, not a 25H2-media problem. The next step remains identifying the
device/namespace object the HAL expects (the id-`0xb`/flags-`0x220` entry and
the never-run bit-`0x10` configuration path), now reproducible on two builds.

Evidence: `/home/agent/.t3/tmp/win24/boot24-over/` (run log, canvas,
result.json). Bootable-but-deadlocking disk in the lab profile:
`v64-disk:win24-overltsc`.

## 25H2 on the LTSC-25H2 volume: the HAL device list and the real failing check (2026-12-04)

The 25H2 nano11 image (`install.esd` index 1) applied over the working LTSC
12 GiB NTFS volume keeps the LTSC VBR/`\bootmgr`/`\Boot\BCD` and boots under
SeaBIOS q35. It was preloaded behind the LTSC MBR chunk into
`v64-disk:win25-v2` (**10 373 chunks / 10 373 MiB in 693 s**, MBR signature
`f14acc31`, single active type-0x07 partition at LBA 2048 covering the disk).
`run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048 --disk 12289`
reaches the Windows logo at **+61 s** and reproduces the HAL failure.

### Measured state

- `KiBugCheckData` = **`[0x5c, 0x110, 0xfffff79f4000a9c0, 0x19, 0xffffffffc0000001]`**
  — `0x5C` `HAL_INITIALIZATION_FAILED`, P1 `0x110`, P3 (HAL phase) `0x19`,
  P4 `STATUS_UNSUCCESSFUL`. The `KeBugCheckEx` return address is
  `base+0x544519`, i.e. the `int3` after the call at RVA `0x544514` in
  `HalpRequestDevice` (`0x544404`), **not** the phase-0xE bugcheck block at
  `0x537ed3`.
- After the bugcheck the reset path wedges in the HAL wait loop
  (`base+0x5420dc`): **TPR = 0xF0**, **EFlags = 0x46 (IF = 0)**, CPL 0,
  `CR0 = 0x80050031`, paging on, `CR3 = 0x1aa000`, `halted = false`, no
  IRR/ISR. The canvas stays on the four-square Windows logo and serial
  receives **0 bytes**. This is the same HIGH_LEVEL deadlock as 24H2.
- Kernel base `0xfffff804a3a70000` was recovered from the RIP ring and checked
  against the PE header (`4d5a9000…`) and the loop bytes (`393d3e3ea000…`).

### The HAL device list, measured by WM-WATCH-RIP

The instrumented v64 core (patch `v64-wm-watch.patch`) now records the exact
ntoskrnl RVAs of the HAL registry path. The list is built by
`HalpAddDeviceDescriptor` (RVA `0x55d78c`, the only writer of
`HalpDeviceList`) in this order:

| # | id (`+0xe4`) | flags (`+0xe0`) | entry (`+0`) |
| --- | --- | --- | --- |
| 1 | 5 | `0x1006007` | `0xfffff79f40001000` |
| 2 | 1 | `0x2` | `0xfffff79f4000a030` |
| 3 | 3 | `0x170` | `0xfffff79f4000a240` |
| 4 | 3 | `0x170` | `0xfffff79f4000a428` |
| 5 | 3 | `0x2` | `0xfffff79f4000a610` |
| 6 | 7 | `0x6863` | `0xfffff79f4000a7f8` |
| 7 | 0xc | `0x210131` | `0xfffff79f4000a9c0` |

**There is no id-8 and no id-0xb entry.** The HAL's own ACPI table lookup
(RVA `0x55d650`) *does* run — the earlier "never runs" note was a logging
artifact (only the first hit batch was written to the log; the final ring has
all 8 calls). Measured signatures and results:

| signature | result |
| --- | --- |
| `DMAR` | NULL (v64 has no DMAR table) |
| `APIC` | found |
| `APIC` | found |
| `FACP` | found |
| `HPET` | found |
| `APIC` | found |
| `WDAT` | NULL |
| `WDRT` | NULL |

All 21 `HalpLookupDevice` calls (RVA `0x5448b0`; rcx=id, rdx=required flags,
r8=forbidden flags, r9=extra test mask) were recorded. The selector chain in
`HalpSelectPrimaryDevice` (RVA `0x53829c`) is:

- **id 0xb / required `0x220` / extra `0x50` → no entry** (twice)
- **id 8 / required `0x60` / forbidden `0x6000` / extra `0xf00` → no entry**
- id 3 / required `0x160` → **matches** the id-3 entry with flags `0x170`
- the registry step (`0x539098`) then calls `0x54640c` on that device, which
  derives **id 0xc / flags `0x210131`** and stores it as the primary device
  `[0xfc2a50]`.

### The HAL waits for the HPET phase-0 interrupt (corrected later the same day)

`HalpTimerInitializeClock` (25H2 `0x544404`, called from the phase-0xE arm at
`0x538b11`) does:

1. `HalpTimerConfigureInterrupt(HalpClockTimer, 0xD1, …)` (`0x544499`) — the
   first request returns 0 (`0x5444a1` hit).
2. The `0x50` capability test passes (`0x5444ee`/`0x5444f0`, `rax=0x210131`).
3. `HalpSetTimer(timer, 2, 0x2625a, 1, …)` (`0x544535`) **succeeds**:
   `0x54453f` was watched with `eax = 0`.
4. The inlined `HalpTimerWaitForPhase0Interrupt` polls `[timer+0x40]` for
   30 ms (`0x544550`–`0x54456c`); a phase-0 ack returns success at
   `0x544572` **without** the state check.
5. On timeout (`0x54456e` → `0x544577`) it requires `[timer+0xb8] & 0x10`
   (`0x54457d`). The timer's state is **0x46**, so it sets
   `r10d = 0xc0000001` at `0x5445b2`, phase `0x19` at `0x5445cd`, and
   bugchecks `0x5C`.

So `P3 = 0x19`/`P4 = 0xc0000001` are the **timeout fallback**: the phase-0
interrupt was never observed. The id-0xb lookup failing is *not* the bug —
the id-3 HPET fallback is the intended non-Hyper-V path (the static audit
below shows no x64 built-in registers type 0xb at all, on any machine).

### Measured HPET state at the hang (before the fix)

The comparator was armed and had expired; the interrupt was simply not
delivered on the line the HAL programmed:

| register | value | meaning |
| --- | --- | --- |
| GCAP_ID | `0x8086a201` | 3 timers, 64-bit, **legacy replacement capable** |
| GEN_CONF | `0x3` | ENABLE + **LEG_RT_CNF** |
| GINTR_STA | `0x0` | no status (edge timer) |
| MAIN_CNT | `0x748a5a9` | running, far past the comparator |
| T0_CONF | `0x8134` | **INT_ENB, 32-bit, one-shot, INT_ROUTE 0** |
| T0_COMPARATOR | `0x62f64` | armed |
| `[0xfc2a50]` | id 0xc, flags `0x210131`, state `0x46`, `[+0x40]=0` | no ack |

The HPET id-3 entry has flags `0x170` (legacy-IRQ capable). v64's HPET legacy
route raised only the **8259 PIC IRQ 0**; the HAL programs an **I/O APIC
input with vector 0xD1**, which the 8259 cannot produce (8259 vectors are
8-aligned), so `HalpTimerClockInterruptStub`/`HalpTimerClockInterrupt` never
ran and `[timer+0x40]` stayed 0.

### Fix: expose the HPET as non-legacy (2026-12-04)

`src/hpet.js` clears GCAP_ID bit 15 (legacy replacement route capable) and
masks `LEG_RT_CNF` out of GENERAL_CONFIG. `HalpHpetDiscover` then assigns each
timer a **dedicated GSI** from its `Tn_INT_ROUTE_CAP` (20-23) and sets flag bit
`0x200`, so the HAL programs that I/O APIC input — a path v64 already routes.
This is one of the two fixes proposed by the research report; the other is
wiring the ISA IRQ line into the I/O APIC as QEMU does.

Measured after the fix (same `v64-disk:win25-v2`, 6-minute boot):

- **No 0x5C**: no wedge-loop probe match, no reset (`lastReset: null`), the run
  ends `state=running`, `error: null`.
- `genConf = 0x1`, **t0Conf = `0xa934` = INT_ENB | 32-bit | INT_ROUTE 20**,
  GINTR_STA 0; the comparator is **re-armed** and tracks the counter
  (+342 s: counter `0xf93a6958`, comparator `0xf93a965f`) — the clock interrupt
  fires and is serviced.
- Final CPU: **TPR = 0**, **EFlags = `0xa03` (IF = 1)**, eip `0x184d8458`,
  CR0 `0x80050031`, CR3 `0x1aa000`, not halted; **18 480 IPIs sent / 18 239
  received** across the two vCPUs. The canvas shows the logo with the boot
  spinner animating.

Windows 11 25H2 therefore passes `HalpTimerInitializeClock` and keeps booting.
It has **not** reached OOBE or the desktop in this run; that is not claimed.

Control for the change: the Windows 10 LTSC disk (`v64-disk:win10-ltsc`)
booted with the same non-legacy HPET for 6 minutes — `t0Conf 0xa934`, the
comparator re-armed and tracking the counter, final TPR 0, IF = 1,
**42 282 IPIs sent / 24 837 received**, `state=running`, no bugcheck. The
6-minute control does not reach the sign-in screen (LTSC took ~+423 s
before), so it proves no HPET regression, not the desktop again.

### Static audit of the descriptor creators

The 11 direct callers of `0x55d78c` (no indirect callers: no `lea`/table
reference to the function exists) set immediate descriptor ids:
**1, 3 (twice), 5, 7, 8 (three times), 0xc, 0xd, 0xf**. No 25H2 ntoskrnl HAL
builder writes id `0xb`. The id-8 timer builder (`0x55c720`) is Hyper-V-only:
its gate (`0x4ad34c` op 3 → `0x55edac`) tests CPUID `0x40000003` and returns
`0xC00000BB` on bare metal (measured at `0x55c75d`), so id 8 is not expected
on bare metal either.

### Method correction: low-16 RIP matching needs base voting

WM-WATCH-RIP matches RVAs by their low 16 bits. Several unrelated ntoskrnl
RVA pairs share a low half-word; e.g. in the 24H2 ring, hits at RVA
`0x109280` were earlier counted as `KeBugCheckEx` (`0x4f9280`) because both
end in `0x9280`. `analyze-watch.mjs` now votes for the 64 KiB-aligned KASLR
base over all hits and keeps only exact RVAs, so the 24H2 "no bugcheck"
result stands (those were `0x109280`) and the 25H2 `0x5C` hit is real
(`base+0x4f9280`). Any future watch analysis should use the base voting.

Evidence: `results/2026-12-04-25h2-hal-deadlock.json`,
`results/2026-12-04-25h2-hal-deadlock.png`,
`results/2026-12-04-25h2-hal-watch.txt`,
`results/2026-12-04-25h2-hpet-fixed.json`,
`results/2026-12-04-25h2-hpet-fixed.png`, `analyze-watch.mjs`,
`v64-wm-watch.patch`. Runs: `/home/agent/.t3/tmp/win24/boot25-v2/`,
`/home/agent/.t3/tmp/win24/boot25-v2-watch/`,
`/home/agent/.t3/tmp/win24/boot25-hpet-before/`,
`/home/agent/.t3/tmp/win24/boot25-hpet-fix1/`.

## 2026-12-29: offline ChildCompletion fix, 25H2 OOBE, and a lock screen

The 2026-12-24 setup dialog ("The computer restarted unexpectedly or
encountered an unexpected error") on `v64-disk:win25-v2` was cleared with the
documented LTSC recovery (`winpe/fix-oobe.cmd`), applied offline to the
IdbDisk's `\Windows\System32\config\SYSTEM` hive with hivex:
`Setup\Status\ChildCompletion\setup.exe` **1 -> 3** and `oobe.exe` **added =
3**. No image was re-applied and no media disk was attached.

Both runs below use `run-fat.mjs --no-media --bios --machine q35 --cpus 2
--mem 2048 --disk 12289 --diskname win25-v2 --port 4310 --interval 30
--parallel --bare-metal --no-hpet` (the config of the TSC/RDTSC/ARAT v64
patches, no HPET).

### Run A (14:21:50Z): OOBE starts, fails creating the default account, black canvas

Started 2026-12-29T14:21:50Z; 441 checkpoints through +13 208 s (the browser
was closed externally at +13 238 s, so the result has no `finishedAt`; the
checkpoints are valid).

- windeploy skipped the setup.exe dialog and launched `oobeldr.exe /system`
  (14:32:50), which ran the `oobeSystem` pass with no unattend file and
  launched `msoobe.exe` (14:37:41).
- `msoobe.exe` logged "Starting OOBE" (14:38:25), built the wizard sections
  PreOOBE/Localization/Registration/Account/End, set the computer name
  `DESKTOP-AFH6KH9`, ran the wizard to the End page (15:04:30), clicked Next
  (15:14:36) and committed LocalUser/ProtectPC/TimeDate.
- It then failed in `TASK PrepareUserOOBE`: "Failed to create the default
  account with hr=0x80070015" (15:15:37), "OOBE failed with hr=0x80004005"
  (15:18:06), `oobeldr.exe` exit 0x80004005. Service waits for audiosrv,
  netprofm, Schedule and Themes timed out (`0x8007041D`, final state
  `SERVICE_START_PENDING`).
- The VGA canvas was **black** (0 lit pixels) from +968 s through the end; no
  OOBE UI was painted in this run.
- No reset and no bugcheck (`lastReset` null in every checkpoint; no
  KiBugCheckData). The last good checkpoint (+13 208 s) reports `running`:
  TPR 0, EFlags 0x246 (IF=1), CPL 0, CR0 0x80050031, CR3 0x1aa000, RIP
  `0x2297ff22` (halted idle), IPI sent 2 965 517 / received 2 240 690.

Evidence: `results/2026-12-29-25h2-oobe-run12-result.json`,
`results/2026-12-29-25h2-oobe-unattendgc-setupact.log` (+ setuperr),
`results/2026-12-29-25h2-oobe-black-canvas.png`.

### Run B (18:08:24Z): OOBE UI paints, console skip, lock screen and first logon

Same disk and flags, started 2026-12-29T18:08:24Z and stopped cleanly with a
`stop` file at 19:31:38Z (elapsed 4 993 s, 167 checkpoints).

- windeploy -> oobeldr -> msoobe ran again (18:16:46 / 18:17:26 / 18:19:57).
  At **18:41:00Z** the OOBE UI painted **"Just a moment..."** on the canvas
  for the first time (`results/2026-12-29-25h2-oobe-just-a-moment.png`); OOBE
  still failed with the same `0x80070015` default-account error (18:42:13)
  and aborted `0x80004005` (18:47:03; oobeldr exit 18:47:14).
- A Shift+F10 console (Administrator: `C:\Windows\system32\cmd.exe`,
  `10.0.26200.5074`) was opened at 18:23:48Z. Unpaced scancode bursts lost
  characters; 25 ms-paced `keyboard_send_scancodes(codes, 25)` echoed
  byte-exactly. In the console: `net user wm Wm2026Lab# /add` and
  `net localgroup administrators wm /add` succeeded (re-running the latter
  returned "System error 1378 ... already a member"), `net user administrator
  /active:yes`, then after the OOBE window exited: `Setup\SetupType=0`,
  `SystemSetupInProgress=0`, `OOBEInProgress=0`, `CmdLine` deleted,
  `Setup\Status\SysprepStatus\GeneralizationState=7`,
  `OOBE\SkipMachineOOBE=1`, `SkipUserOOBE=1`, and
  `echo WMSKIP > C:\wm-skip-ok.txt`. All returned "The operation completed
  successfully." (`results/2026-12-29-25h2-oobe-console-wm.png`,
  `results/2026-12-29-25h2-oobe-console-skip.png`; exact list in
  `results/2026-12-29-25h2-console-actions.txt`).
- `shutdown /r /t 0 /f` returned to the prompt without a reset;
  `shutdown /r /t 1 /f` reset the guest at **+3068 s (18:59:32Z)**:
  `lastReset` count 1, reason `cf9`, RIP `0xfffff800b4f3ed8e`, CS 0x10, CPL 0,
  CR3 0x1aa000. A SYSTEM-hive read-back after the run confirms the keys:
  `SetupType 0`, `SystemSetupInProgress 0`, `OOBEInProgress 0`, `CmdLine`
  absent, `GeneralizationState 7`, `ChildCompletion` `setup.exe=3`,
  `oobe.exe=3`, `oobeldr.exe=1`; `\wm-skip-ok.txt` exists.
- The restart did not run OOBE again (no windeploy/msoobe entries after
  18:47). At **+3550 s (19:07:34Z)** the **Windows 11 lock screen** painted
  ("7:07 Tuesday, December 29"; `results/2026-12-29-25h2-lock-screen.png`).
  One Space scancode dismissed it; at **+3640 s (19:09:04Z)** the Windows
  built-in **Administrator** sign-in tile showed **"Welcome"**
  (`results/2026-12-29-25h2-signin-welcome.png`), and at 19:20:28Z the monitor
  process list showed **explorer.exe** running in that session
  (`results/2026-12-29-25h2-run13-monitor.log`).
- The canvas stayed **black** from +3880 s (19:13) to the stop at 19:31:38,
  including after explorer.exe started: a visible desktop is **not** claimed.
  The final `result.json` snapshot is `running`, canvas 0 lit, lastReset count
  1 (`cf9`), no bugcheck and no KiBugCheckData; CPU sample EIP `0xcdd134f8`,
  EFlags 0x2 (IF=0 at the slice-boundary sample), CPL 0, CR0 0x80050031, CR3
  0x36068000, runnable; APIC TPR 0, ISR [209]; IPI sent 294 345 / received
  238 160. (The guest was executing the logon flow; the checkpoint samples in
  this run caught kernel slice boundaries with IF=0, unlike Run A's halted
  IF=1 idle sample.)

Evidence: `results/2026-12-29-25h2-run13-result.json`,
`results/2026-12-29-25h2-run13-unattendgc-setupact.log` (+ setuperr),
`results/2026-12-29-25h2-run13-monitor.log`,
`results/2026-12-29-25h2-oobe-to-signin.json` (summary), and the screenshots
above.

### HPET-fixed build on the preserved 24H2 disk (optional check)

The same 2026-12-29 v64 build (default HPET, no `--no-hpet`/`--bare-metal`;
`run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048 --disk 12289
--diskname win24-overltsc --port 4310 --interval 30 --minutes 8`) was run on
the preserved `v64-disk:win24-overltsc` disk for 8 min (16 checkpoints,
finished 19:40:55Z). It no longer shows the 2026-12-04 HAL deadlock: HPET
GEN_CONF `0x1`, T0_CONF `0xa934` (INT_ENB | 32-bit | GSI 20) with the
comparator tracking the counter; the canvas logo/spinner **animates** (15
distinct frames, lit 12 100–12 330, colours 118–122) where the deadlock run was
one static frame (lit 12 100, colours 106); final `running`, no reset, TPR 0,
ISR/IRR empty, EFlags 0x286 (IF=1), EIP `0x744078f4`, CR3 0x7e10f000, IPI sent
40 193 / received 44 356 (deadlock run: EFlags 0x46 IF=0, TPR 0xF0, IPI sent
2 / received 0, EIP `0xd0a420ec`). It is still on the boot logo after 8 min; a
24H2 lock screen/desktop is not claimed.

Evidence: `results/2026-12-29-24h2-hpet-fixed.json`,
`results/2026-12-29-24h2-hpet-fixed.png`.

## 2026-12-31: Windows 11 25H2 visible desktop; the black canvas is monitor power-off + long shell initialisation

The 2026-12-29 run stopped 11 min after `explorer.exe` started and claimed no
visible desktop. A 120-minute run on the same `v64-disk:win25-v2` (post-run13
state; `run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048
--disk 12289 --diskname win25-v2 --port 4310 --interval 30 --parallel
--bare-metal --no-hpet`, started 14:21:22Z, ended 16:21:40Z, 239 checkpoints)
**does render the desktop**, and explains both black periods:

- **15:33:55Z (elapsed ~+4354 s): first full-screen desktop paint** —
  1024×768×32, lit 786 432, 76 726 non-zero sampled VRAM bytes. The dark
  desktop background is followed by `C:\Windows\System32\tzsync.exe` and
  `net.exe` console windows, a File Explorer window and Task Manager
  (`results/2026-12-31-25h2-desktop-first-paint.png`,
  `...-desktop-tzsync-console.png`, `...-desktop-taskmgr-explorer.png`,
  `...-desktop-taskmgr-net.png`). At **15:46:38Z** Task Manager's populated
  process list (Apps: Task Manager; Background processes 20; CPU/Memory/Disk/
  Network columns) is on the canvas (`...-desktop-task-manager.png`). The
  desktop stays visible until **15:56:47Z** (22.9 min;
  `...-desktop-last-visible.png`).
- **The VGA/display path never breaks.** The v64 `bochs_vga` adapter
  (PCI 1234:1111, bound to `Microsoft Basic Display Adapter`, service
  `BasicDisplay`, `basicdisplay.inf_amd64_2753efdbb0d9a226`, registry
  `GraphicsDrivers\Configuration\MSBDD_NOEDID_1234_1111_…`: 1024×768,
  PixelFormat 21 = B8G8R8A8_UNORM) has exactly two states all run:
  `1024×768×24` (boot logo, VBE dispi `0x41`) until **14:39:40Z**, then
  `1024×768×32` (dispi `0x41`, svga enabled) from the logo→spinner handoff
  to the end. A second legacy VGA reset at 15:14:38Z (the input wake) returns
  to the same `1024×768×32` state. There is **no VGA register/mode write at
  either black transition**; the guest itself zeroes the framebuffer
  (`vramStats nz = 0` across the 8 MiB VRAM sample).
- **What the black after Administrator "Welcome" is** (15:00:15Z–15:33:55Z,
  33.7 min): Windows turns the monitor off at **15:00:08Z**
  (`Microsoft-Windows-Kernel-Power` event 566, `Reason 12`, monitor off;
  previous on-session 2202.9 s) and the driver clears the LFB. Input at
  **15:14:39Z** wakes the monitor (event 566, `Reason 31`, off-session
  871.3 s) and coincides with the VGA reset, but the screen stays black
  because the **user-session shell is still initialising**: `explorer.exe`
  PID 208 starts ~15:05Z and loads shell modules for ~28 min under host load
  ~23; `LogonUI.exe` exits, `Ctrl+Shift+Esc` launches `Taskmgr.exe` (PID 932)
  at 15:16Z, and the desktop finally paints at 15:33:55Z. It needed more
  wall-clock time, not a different mode.
- **The second black** (15:56:51Z→run end) is another Windows monitor
  power-off: event 566 at **15:56:52Z** (`Reason 12`, monitor off; on-session
  2533.7 s = 42.2 min after the wake, 40.7 min after the last key at
  15:16:11Z), framebuffer zeroed, no VGA mode change, no input afterwards to
  wake it. Session type 1 = monitor off, type 0 = monitor on (derived from the
  15:14:39Z wake and 15:56:52Z blank).
- **Shell defects are Windows/nano11-side, not display.** `ShellHost.exe`
  crash-loops with `Application Error 1000` `c0000409` in
  `ControlCenter.dll 0.0.0.0+0x123066` (15:22:41, 15:29:48, 15:32:11,
  15:37:50, 15:49:31Z); `Explorer.EXE` crashes `c0000409` at
  `Explorer.EXE+0xd7384` (15:38:43Z) and `explorer.exe` PID 208 is gone by
  15:49:20Z (`slui.exe` appears). `dwm.exe` PID 536 and `Taskmgr.exe` PID 932
  stay alive and Task Manager remains on the visible desktop after explorer
  exits. The lock screen (`...-lock-screen.png`) and Administrator Welcome
  (`...-signin-welcome.png`) paint normally earlier.
- **Kernel healthy at the end**: state `running`, `KiBugCheckData` all zero,
  `lastReset` null, serial 0 B, TPR 0, APIC ISR `[209]` (0xD1 clock), final
  sample EIP `0x9ab734f8` (0xD1 stub) / other core halted, EFlags `0x46` at a
  slice boundary; no reset or wedge. Evidence includes the raw event-log
  excerpt (`results/2026-12-31-25h2-desktop-run1-events.txt`), VGA timeline
  and events, monitor log, 2-second canvas samples, and the run result.

What remains: a *stable* shell (taskbar/Start not observed; Explorer/
ShellHost crash in nano11), a keep-alive or power-timeout change so the
monitor is not blanked during long observation, and a re-boot test that
input wakes the monitor after a Kernel-Power 566 off event.

Evidence: `results/2026-12-31-25h2-desktop.json`,
`results/2026-12-31-25h2-desktop-run1-result.json`,
`results/2026-12-31-25h2-desktop-run1-monitor.log`,
`results/2026-12-31-25h2-desktop-run1-vga-timeline.json`,
`results/2026-12-31-25h2-desktop-run1-vga-events.jsonl`,
`results/2026-12-31-25h2-desktop-run1-lit.log`,
`results/2026-12-31-25h2-desktop-run1-events.txt`,
`results/2026-12-31-25h2-desktop-run1-events.json`,
`results/2026-12-31-25h2-desktop-first-paint.png`,
`results/2026-12-31-25h2-desktop-task-manager.png`,
`results/2026-12-31-25h2-desktop-last-visible.png`,
`results/2026-12-31-25h2-desktop-monitor-off-black.png`.

### Run2 (2026-12-31 19:52–20:55Z): fast desktop, keep-alive, wake test, shell crashes persist

Same `v64-disk:win25-v2`, same flags, 150-minute window, on a quiet host
(load ~3–4 vs ~23 in run1), with a CDP watcher sending Shift every 90 s and
capturing the canvas:

- **Boot/desktop is much faster on a quiet host**: 32bpp VGA handoff at
  **19:56:04Z (+228 s)**, LogonUI/dwm at +388 s, lock screen at +573 s,
  Administrator Welcome at +663 s, **desktop background at +819 s
  (20:05:55Z)** (solid dark, lit 786 432), and **Task Manager + process list
  at +1626 s (20:19:22Z)** (`results/2026-12-31-25h2-run2-task-manager.png`,
  `...-task-manager-stable.png`). That is +4354 s → +819/+1626 s.
- **Wake test PASSED**: with the keep-alive disabled at 20:22Z, Windows
  powered the monitor off at **20:37:42.531Z** (`Kernel-Power` 566, Reason
  12; previous on-session 2688.1 s), the canvas went lit=0 and VRAM nz=0 with
  no VGA mode change. A single Shift keypress at **20:38:05.795Z** produced
  the monitor-on event 566 (Reason 31, off-session 23.48 s) at
  **20:38:06.072Z** and the same Task Manager desktop repainted (lit 783 074)
  at **20:38:09.888Z** (`...-run2-monitor-off-black.png`,
  `...-run2-wake-restored.png`). The 90 s Shift keep-alive then held the
  desktop visible to the stop at 20:54:56Z, 16.7 min after wake — past the
  ~15.8 min idle timeout that had turned the monitor off. The idle timeout
  is therefore ~15.8 min from the last input in this guest, and input wakes
  it in ~0.3 s.
- **Shell crash loop persists at low load**: `ShellHost.exe` fails-fast
  (`c0000409`, `ControlCenter.dll 0.0.0.0+0x123066`) at 20:15:27, 20:33:35,
  20:47:35 and 20:53:10Z; `Explorer.EXE` fails-fast (`c0000409`,
  `Explorer.EXE+0xd7384`) at 20:19:30Z. Static disassembly of the image
  files: the Explorer site is a fail-fast helper call from
  `pcshell\shell\explorer\tray.cpp` line 737 (helper sets E_UNEXPECTED
  `0x8000ffff`); the ControlCenter site is a fail-fast helper call from
  `pcshell\shell\ControlCenter\Dll\XamlApplication.cpp` line 143 (with an
  HRESULT argument). ControlCenter.dll on disk is version
  10.0.26100.5074 while WER reports 0.0.0.0. Run2 had **no** StateRepository
  7022 ServiceHang (run1 did), yet the same crashes recur; other services
  still timed out (Audiosrv/BFE/LanmanWorkstation 45 s, Inventory/Storage/
  cbdhsvc/Health/Security 7022, Windows Search 30 s) and DCOM 10010
  `Windows.Internal.StateRepository.User` fired at 20:09:36Z. So
  StateRepository startup timeout alone is not the cause; XAML/AppX
  activation or a nano11 shell dependency is the remaining suspect.
  Actionable: `SYSTEM\ControlSet001\Control\ServicesPipeTimeout` is absent
  (30 s default); an offline hivex patch adding 300000 ms was prepared
  (1512-byte / 36-run diff, patchable with `idb-ntfs --patch`) but not yet
  tested.
- **Session state**: no auto-login — Winlogon has no AutoAdminLogon /
  DefaultUserName / DefaultPassword keys; the lock screen needed Space twice
  (20:01:49Z, 20:02:58Z) before Administrator Welcome. ProfileList contains
  only Administrator (SID `…-500`); `wm` has no profile and was not logged
  in. No taskbar/Start appeared; the Win key only moved selection to the
  Task Manager list (`...-run2-win-key-no-start.png`), Win+R + `cmd` did not
  open a Run dialog or cmd.exe, and Task Manager's File→Run new task (F10)
  did not open its dialog. Ctrl+Shift+Esc and mouse clicks work.
- **Kernel healthy**: no bugcheck (monitor KiBugCheckData 0 in all 29
  samples; `lastReset` null; final state running). One WER 1001 labelled
  `BlueScreen` at 20:52:23Z has no matching KiBugCheckData/state change and
  is recorded as an anomaly.

Evidence: `results/2026-12-31-25h2-desktop-run2.json`,
`results/2026-12-31-25h2-desktop-run2-result.json`,
`...-run2-monitor.log`, `...-run2-vga-timeline.json`,
`...-run2-vga-events.jsonl`, `...-run2-watcher.log`, `...-run2-wake.log`,
`...-run2-lit.log`, `...-run2-events.txt`, `...-run2-events.json`, and the
run2 screenshots.

### Run3 (2026-12-31 21:00–21:28Z): ServicesPipeTimeout=300000 negative test for the shell crash

`SYSTEM\ControlSet001\Control\ServicesPipeTimeout` was absent (30 s
default). An offline hivex edit added `ServicesPipeTimeout = 300000`
(REG_DWORD) to the `win25-v2` SYSTEM hive (1512-byte / 36-run diff written
back with `idb-ntfs.mjs --patch`; read-back byte-identical sha256
`76740d70…`, value 300000 verified; pre-patch hive kept as
`/tmp/opencode/run2-SYSTEM.orig`). Boot on the same flags:

- lock screen at **21:09:54Z (+543 s)**, Administrator Welcome ~21:11:30Z,
  **desktop background at 21:13:39Z (+768 s)**;
- service-start timeouts drop measurably: run3 has only SCM 7000
  `edgeupdate` and one 7022 `Storage Service`, **no 7009 45 s/30 s
  timeouts and no StateRepository 7022/ServiceHang** (run2 had many);
  one DCOM 10010 `StateRepository.FileTypeAssociation` remains at
  21:16:49Z;
- **the shell crash loop is unchanged**: `ShellHost.exe` Application Error
  1000 `c0000409` in `ControlCenter.dll 0.0.0.0+0x123066` at 21:23:13Z and
  `Explorer.EXE` `c0000409` at `Explorer.EXE+0xd7384` at 21:23:58Z; no
  taskbar/Start, screen stays solid desktop background + cursor (lit
  786 379, colours 2) to the stop at 21:27:56Z. Kernel running, no
  bugcheck.
- Keep-alive note: five Shift presses opened the Sticky Keys dialog
  (`results/2026-12-31-25h2-run3-sticky-keys-keepalive.png`); dismissed
  with Escape and keep-alive switched to `sendMouseDelta(±1, 0)` mouse
  deltas. Use mouse deltas, not repeated Shift, for keep-alive.

Conclusion: raising `ServicesPipeTimeout` fixes the SCM service-start
timeouts but **does not** fix the ShellHost/Explorer fail-fast crash; the
remaining suspect is XAML/AppX activation or a missing nano11 shell
component, not service-start timing.

Evidence: `results/2026-12-31-25h2-desktop-run3.json`,
`...-run3-monitor.log`, `...-run3-watcher.log`, `...-run3-lit.log`,
`...-run3-vga-timeline.json`, `...-run3-events.txt`, `...-run3-events.json`,
and the run3 screenshots.

### Phase 3 (2026-12-31 21:37Z – 2027-01-01 00:40Z): per-user AppX registrations are missing for Administrator; fix not boot-tested

Offline evidence (WER reports, event logs, StateRepository SQLite, source-media
comparison, and disassembly of the crash sites) narrows the 25H2 shell crash
loop to **missing per-user AppX registrations for Administrator**:

- **Crash signatures**: WER reports (`results/2026-12-31-25h2-shell-wer.txt`)
  are BEX64 `c0000409` with exception data `0x7` (FAST_FAIL_FATAL_APP_EXIT):
  `ShellHost.exe` in `ControlCenter.dll+0x123066` and `Explorer.EXE` at
  `Explorer.EXE+0xd7384`. Disassembly: `ControlCenter.dll 0x180122f90` retries
  `AddDependencyToProcessPackageGraph(L"Microsoft.UI.Xaml.CBS_8wekyb3d8bbwe")`
  7×5 s then fails fast at `0x180123061` (`XamlApplication.cpp:143`);
  `Explorer.EXE 0x1400d71c1` queries COM vtable+0x30 for
  `WindowsUdk.UI.Shell.TaskbarControllerExtension` / `Taskbar` /
  `com.microsoft.windows.extensions.xaml.taskbar`, then fails fast at
  `0x1400d737f` (`tray.cpp:737`, helper sets `0x8000ffff`). That taskbar
  extension is declared in `MicrosoftWindows.Client.CBS` / `Client.Core`,
  whose manifests exist on disk but are not registered for Administrator.
- **StateRepository** (`results/2026-12-31-25h2-shell-srd-queries.txt`): user 1
  is SYSTEM (`S-1-5-18`), user 2 is Administrator (`…-500`). After run3
  `PackageUser` is `[(1, 75)]` — **Administrator has zero packages**. After
  run6 it has only `Microsoft.UI.Xaml.CBS`; after run7–run9 it has
  `Microsoft.UI.Xaml.CBS` + `Microsoft.Windows.AugLoop.CBS`, still none of
  Client.Core/Client.CBS/ShellExperienceHost/StartMenuExperienceHost.
- **AppX deployment** (`results/2026-12-31-25h2-shell-events.txt`): run5 and
  run7 events 856/857 report `FoundState=False` for 36 package families for
  Administrator (queries only). Launching Task Manager in run5 triggered a real
  per-user registration: event 400 at 22:37:59.195Z with
  `CallingProcess=Taskmgr.exe`, event 613 at 22:38:02.571Z with **overall time
  244,140 ms and `Check approval cost: 187,235 ms`**. Run6 showed State
  Repository Service hang (SCM 7022 22:56:54Z, AppXSVC 7001 22:57:12Z, WER
  `ServiceHang StateRepository` at 22:57:12Z), so first-logon provisioning is
  not completing.
- **Source media**: `Microsoft.UI.Xaml.CBS` is complete in nano11 and
  machine-registered (the defect is per-user registration);
  `MicrosoftWindows.Client.AIX` is stripped in nano11 (only Assets/VCLibs, no
  manifest/resources) while 24H2's package lacks `AIXApp` — a separate debloat
  gap, not the first-order crash cause.
- **Registration attempts (run5–run9)**: `AutoAdminLogon=wm` (run5) did not
  create/login `wm`; long `Userinit` PowerShell (run6), short `Userinit`
  cmd/powershell (run7), and a `Winlogon\Shell` cmd/powershell override (run8)
  produced no `C:\wm.ps1`, no `C:\wm-reg.log`, and no cmd/PowerShell process;
  default `Shell=explorer.exe`/`Userinit=userinit.exe,` restored for run9.
  Run7 still crashed `Explorer.EXE` (`c0000409`, offset `0xd7384`, 23:26:07Z).
  Run9 first login reached a black desktop with a dialog at ~00:17:01Z, then
  the guest reset via port `0xcf9` at **00:17:04.898Z** with bugcheck **0xEF
  CRITICAL_PROCESS_DIED** (WER 1001 at 00:21:15.961Z, minidump
  `C:\Windows\Minidump\010127-225843-01.dmp`); `svchost.exe_DPS` crashed
  (`c0000005` in ntdll) at 00:11:11Z, and after reboot `svchost.exe_UserManager`
  crashed (`c0000005` in usermgr.dll) at 00:29:57Z, leaving logon stuck at
  "Welcome" (`results/2026-12-31-25h2-shell-run9-welcome-stuck.png`).

**Honest status**: no working taskbar/Start/Win+R was boot-tested. Task
Manager-triggered `Microsoft.UI.Xaml.CBS` registration alone is insufficient
(or at least unproven: Explorer still crashed in run7, and run9 hit the
separate `0xEF` bugcheck). Next: get a reliable Administrator-session command
vector (e.g. Task Manager → Run new task, or fix the logon-shell injection) and
register Client.Core, Client.CBS, ShellExperienceHost and
StartMenuExperienceHost; restore stripped AIX or use non-stripped 25H2 media as
the fallback.

Evidence: `results/2026-12-31-25h2-shell-phase3-findings.md`,
`results/2026-12-31-25h2-shell-phase3.json`,
`results/2026-12-31-25h2-shell-wer.txt`,
`results/2026-12-31-25h2-shell-srd-queries.txt`,
`results/2026-12-31-25h2-shell-events.txt`,
`results/2026-12-31-25h2-shell-minidump.txt`, and the run4/run7/run9
screenshots.

## 2027-01-01: Phase 4 — fresh-disk OOBE test of A2; empty SAM hive blocks OOBE

A2's offline `SystemSetupInProgress=0` fix was boot-tested on a **fresh** disk
(`win25-oobe`, preloaded from `/home/agent/.t3/tmp/win24/ltsc-25h2.img` at
chunk 1 + `chunk0.bin`; `win25-v2` left untouched/read-only). The SYSTEM hive
was edited offline with hivex (read-back verified): `Setup\SystemSetupInProgress
= 0`, `Setup\Status\ChildCompletion\setup.exe = 3`, `oobe.exe = 3`, keeping
`OOBEInProgress=1`, `SetupType=1`, `SetupPhase=4`, `CmdLine=oobe\windeploy.exe`.

- **Run1 (win25-oobe, 01:03–01:31Z): A2 fix alone fails at SAM init.** Boot
  logo+spinner to ~+1080 s, black+spinner, then at **~+1281 s** BSOD
  **`Stop code: 0xC00002E3` (`STATUS_SAM_INIT_FAILURE`)** and reset via port
  `0xcf9` at 01:24:35.353Z (second boot repeats). The disk's
  `\Windows\System32\config\SAM` is **8192 bytes with an empty root** (mtime
  2024-04-01, unchanged); the nano11 `install.esd` SAM and the
  `install24.wim` (Windows 11 Home 24H2) SAM are also the same 8192-byte empty
  hive. The image expects `setup.exe` specialize to initialize SAM, but the
  `ChildCompletion\setup.exe=3` bypass skips that specialize; `Profsvc`'s
  `SystemSetupInProgress` gate is fixed, but OOBE's first SAM operation now
  fails.
- **Runs 2–4: borrowing win25-v2's populated SAM is not sufficient.** Copying
  win25-v2 SAM (65536 B) + SECURITY (32768 B) without their `SAM.LOG1`/
  `SECURITY.LOG1` (65536 B each) gives **`BAD_SYSTEM_CONFIG_INFO` (0x74)** at
  the same ~+1282 s point (run2). Copying the LOG1 files too (run3) avoids the
  BSOD but boot hangs at 8 processes (System/Registry/smss/csrss/wininit/
  winlogon/services; **no LSASS**, no userinit/explorer) for 32+ min. Also
  copying win25-v2's LSA boot key (`ControlSet001\Control\Lsa\JD`,
  `Skew1`, `GBG`, `Data`; 274-byte diff) into base SYSTEM still hangs at the
  same 8-process point (run4). The borrowed SAM/SECURITY need more matching
  SYSTEM/SOFTWARE state (or a real specialize run).
- **win25-v2 run14 (step 3 attempt):** default Shell/Userinit; Administrator
  already has XAML.CBS + AugLoop.CBS. Lock screen +613 s, Welcome +663 s, but
  Welcome hung until ~+1595 s, then black desktop+cursor; `Ctrl+Shift+Esc`
  launched `Taskmgr.exe` PID 1804, but the screen never painted Task Manager
  or a dialog (no ShellHost); blind `Alt+F`/`Enter` and `Win+R` + typed
  PowerShell attempts launched no `powershell.exe`/`cmd.exe`. No Client.Core/
  Client.CBS/ShellExperienceHost/StartMenuExperienceHost registration occurred.
- **24H2 static check only:** `install24.wim` image 1 is Windows 11 Home 24H2;
  its SAM hive is the same empty 8192-byte hive, so the fresh-disk OOBE/SAM
  gate applies there too. 24H2 was **not booted** in Phase 4; no 24H2 boot
  claim is made.

Conclusion: A2's `SystemSetupInProgress=0` gate fix is boot-tested and
necessary, but on a host-applied image the ChildCompletion setup.exe bypass
also skips the specialize pass that creates SAM. **No user session with
OOBE-created AppX packages was reached; no taskbar/Start/Win+R fix is
claimed.** Next honest steps: let `setup.exe` specialize run on a fresh disk
(without the setup.exe ChildCompletion bypass), build a fully matching
SYSTEM+SOFTWARE+SAM+SECURITY config clone with OOBE re-enabled, or obtain a
stable Administrator command vector to run the package registration script.

Evidence: `results/2027-01-01-25h2-oobe-phase4-findings.md`,
`results/2027-01-01-25h2-oobe-phase4.json`,
`results/2027-01-01-25h2-oobe-fresh-sam-evidence.txt`,
`results/2027-01-01-25h2-oobe-fresh-run{1,2,3,4}-*`,
`results/2027-01-01-25h2-v2-run14-*`.

## 2027-01-01: Phase 5 — fresh-disk setup/specialize without the ChildCompletion bypass; non-stripped 24H2 reaches the same AppX pre-registration stall

Following Phase 4, fresh disks were booted with the WIM's own setup state (no ChildCompletion
bypass, no skip keys; `SystemSetupInProgress=1`, empty SAM) so `setup.exe` specialize could run.

- **Fresh 25H2 (`win25-fresh`, preloaded from `ltsc-25h2.img` at chunk 1 + `chunk0.bin`;
  `win25-v2`/`win25-oobe` untouched).** Offline state verified: `SystemSetupInProgress=1`,
  `OOBEInProgress=1`, `SetupType=1`, `CmdLine=oobe\windeploy.exe`, no ChildCompletion/Skip keys,
  SAM 8192 empty root. Boot: logo+spinner ~+1080 s, `lsass.exe` at ~+1269 s (SAM initialized, no
  `0xC00002E3`), `windeploy.exe`/`Setup.exe` ~+1703 s, "Starting services" ~+3123 s,
  "Getting devices ready" ~+3665 s (66% at +4231 s), **"Getting ready" ~+4772 s**; stopped at
  +8114 s still in pre-registration. After stop: SAM 65536 B with built-in accounts
  (Administrator/Guest/DefaultAccount/WDAGUtilityAccount), `SetupType=2`,
  `SystemSetupInProgress=1`, `ChildCompletion\setup.exe=1`, no user profiles.
  `setupact.log`: `Callback_Specialize` ran; `AppxSysprepSpecializeOnline` got **64 packages to
  pre-register**; at 06:21:24–31Z **12 packages failed with `0x80070002`** — including
  `Microsoft.UI.Xaml.CBS`, `MicrosoftWindows.Client.Core`, `MicrosoftWindows.Client.CBS`,
  `Microsoft.Windows.StartMenuExperienceHost`, `Microsoft.Windows.ShellExperienceHost`, plus
  CloudExperienceHost/BioEnrollment/AAD.BrokerPlugin/OOBE flows/UndockedDevKit/immersivecontrolpanel.
  Successful pre-registration is very slow (~2.4–7 min each; 4 succeeded + DesktopAppInstaller in
  progress by stop); AppXDeploymentServer events show 633/607/854/8100/8105/8101/617/400/635.
  `StateRepository-Machine.srd` has 6 packages, all user 1 SYSTEM; no user 2/profile.
- **Fresh non-stripped 24H2 (`win24-fresh`).** Built `/home/agent/.t3/tmp/win24/ltsc-24h2.img` by
  copying `ltsc-25h2.img` (keeping LTSC VBR/`bootmgr`/BCD/MFT) and applying `install24.wim` image 1
  (Windows 11 Home 24H2) via ntfs-3g + `wimlib-imagex apply`; offline state same fresh values
  (`SystemSetupInProgress=1`, `OOBEInProgress=1`, `SetupType=1`, no ChildCompletion/Skip keys,
  empty SAM). Preloaded as `win24-fresh` (11790 chunks), chunk0 patched. Boot with the same
  q35/2 vCPU/2048 MiB/no-HPET flags: black+spinner ~+1412 s, logo+spinner ~+2136 s, "Starting
  services" ~+3773 s, **"Getting devices ready 100%" ~+4880 s**, **"Getting ready" ~+5422 s**;
  still "Getting ready" at run end +9015 s. `setupact.log`: specialize ran, SAM 65536 B with
  built-in accounts; `setuperr.log` has one non-fatal SPPNP `Failed to ensure system services have
  been started. Err = 0x4005[gle=0xb7]`; `AppxSysprepSpecializeOnline` got **102 packages to
  pre-register**; at 09:23:39–51Z **the same 12 SystemApps packages failed with `0x80070002`**
  (so that failure is not nano11 stripping); only 7 packages pre-registered by 09:56:13 (~2–5 min
  each). `StateRepository-Machine.srd`: 13 packages, all user 1 SYSTEM; no user 2/profile;
  `SetupType=2`, `SystemSetupInProgress=1`, `ChildCompletion\setup.exe=1`.

Conclusion: letting specialize run fixes SAM initialization and advances both images to
"Getting ready", but this environment stalls in slow per-package AppX pre-registration (~minutes
each; 102 packages on 24H2, 64 on nano11) and both images show the same 12 SystemApps
`0x80070002` pre-register failures (including all XAML/taskbar/Start packages). No OOBE UI, user
profile, desktop, taskbar or Start was reached; **no taskbar/Start success is claimed**.

Evidence: `results/2027-01-01-25h2-oobe-phase5-findings.md`,
`results/2027-01-01-25h2-oobe-phase5.json`,
`results/2027-01-01-25h2-fresh-run1-{findings.txt,setupact.log,log.txt,getting-devices-66.png,getting-ready.png}`,
`results/2027-01-01-24h2-fresh-run1-{findings.txt,setupact.log,setuperr.log,log.txt,getting-devices-100.png,getting-ready.png}`.

## 2027-01-01: Phase 6 — 12 SystemApps pre-register 0x80070002 diagnosed; pre-register stall is StateRepository/camsvc timeout; fix tests

- **The 12 `0x80070002` pre-register failures are benign SystemApps mismatches, not missing
  payload/framework.** All 12 (CloudExperienceHost, BioEnrollment, AAD.BrokerPlugin,
  OOBENetworkConnectionFlow, OOBENetworkCaptivePortal, UndockedDevKit, Microsoft.UI.Xaml.CBS,
  Client.Core, Client.CBS, StartMenuExperienceHost, ShellExperienceHost, immersivecontrolpanel)
  are `Windows\SystemApps` packages: none exists under `Program Files\WindowsApps` on
  `win24-fresh`; complete payloads/manifests exist under `Windows\SystemApps` in both
  `install24.wim` and the nano11 disk (e.g. UI.Xaml.CBS has AppxManifest 22501 B, AppxBlockMap
  29321 B, AppxSignature 12205 B, resources.pri 2124600 B, Microsoft.UI.Xaml.dll 6089760 B;
  ShellExperienceHost's directory is `ShellExperienceHost_cw5n1h2txyewy`). Frameworks
  (VCLibs.140.00/UWPDesktop, UI.Xaml.2.8, .NET Native) are WindowsApps packages and pre-register
  successfully later (25H2 06:35–06:47Z; 24H2 09:34–09:46Z). The 12 fail fast once (event 633
  Options=0x10000000 → event 635 HResult=0x80070002 in ~0.1–1 s; no 607/854/400/613, no retry)
  and identically on non-stripped 24H2. The missing path is the staged package location under
  `Program Files\WindowsApps` (no appxalluserstore staged key for SystemApps); they register
  per-user at OOBE/first logon from `Windows\SystemApps`.
- **The pre-register stall is not a deadlock.** Successful packages take ~2–7 min each. On 24H2
  each success follows a DCOM 10010 `Windows.Internal.CapabilityAccess.Management.CapabilityProvisioning`
  timeout by ~25–40 s (events at 09:33:29/09:36:47/09:39:55/09:42:53/09:46:08/09:51:06/09:54:51
  for successes 09:34:02/09:37:21/09:40:20/09:43:29/09:46:33/09:51:48/09:56:13); the class is in
  `CapabilityAccessManager.dll` (camsvc `svchost -k osprivacy -p`). State Repository Service
  timed out/hung (24H2 SCM 7009 30 s 08:51:09Z, 7000 08:51:11Z, 7022 09:07:58Z, AppXSVC 7001
  09:08:13Z, AppXDeployment event 302 appxsvc 0x800705b4 09:14:46Z; 25H2 7009 45 s 05:38:54Z,
  camsvc 7001 05:39:01Z, 7022 05:58:39Z, AppXSVC 7001 05:58:54Z, 7044 06:05:13Z). Estimate:
  25H2 64 packages (~52 slow) ≈ 3–6 h; 24H2 102 packages (~90 slow) ≈ 6–9 h.
- **Fix test 1 — ServicesPipeTimeout=300000 (`win25-fresh2`):** fresh disk preloaded from
  `ltsc-25h2.img` + chunk0; SYSTEM patched offline (`ControlSet001\Control\ServicesPipeTimeout =
  300000`, same 9175040 B, sha256 `4fd22e3a…82a3f5`, verified). Reached Starting services
  +2882 s, Getting devices ready +3496 s, Getting ready +4700 s; stopped +5679 s still in staging
  before “Got 64 packages”. System.evtx still shows State Repository Service 7044 11:39:12Z →
  7022 11:40:12Z, camsvc 7001 11:40:12Z, AppXSVC 7001 11:40:24/11:43:39/12:03:53Z and DCOM
  StateRepository.User timeouts — the fix did not remove the service failures (pre-register
  speed untested because stopped before that phase).
- **Fix test 2 — hybrid OOBE (`win25-fresh2`):** after partial specialize initialized SAM
  (65536 B, built-in accounts), patched SYSTEM offline to `SystemSetupInProgress=0`,
  `ChildCompletion\setup.exe=3`, `oobe.exe=3` (keeping `OOBEInProgress=1`, `SetupType=2`,
  `CmdLine=oobe\windeploy.exe`; same 9699328 B, sha256 `3ee9ac87…28bab5`). Boot
  12:15:27–12:57:56Z: ~+1200 s `msoobe.exe` PID 1172, `oobeldr.exe`, `windeploy.exe`,
  `FirstLogonAnim` run and the screen shows **“Just a moment...”**
  (`results/2027-01-01-25h2-p6-hybrid-oobe-just-a-moment.png`). UnattendGC/setupact.log:
  “Running OOBE wizard...” 12:31:00, pages created, “SETACTIVE: wizard page for page End”
  12:35:13, “Running utilman.exe” 12:35:41; setuperr.log has msoobe WaitForService failures for
  netprofm (12:27:58) and Schedule (12:30:17/12:31:00), 0x8007041D. The screen stayed on
  “Just a moment...” for 40+ min; **no OOBE page appeared**, SAM still has only built-in accounts
  (no defaultuser0/new user), no profile dirs, no explorer/ShellHost/userinit. System.evtx:
  12:38:40 7044 State Repository Service, 12:38:46 7022 State Repository Service, 12:38:46 7001
  camsvc | State Repository Service, 12:39:07 7001 AppXSVC | State Repository Service; WER 1001
  ServiceHang StateRepository 12:39:07.

Conclusion: the 12 `0x80070002` failures are benign SystemApps pre-register mismatches; the real
blockers are the StateRepository service hang (SCM 7009/7022) and resulting camsvc/AppX service
timeouts (multi-minute per-package pre-registration), plus OOBE UI not rendering/creating a user
when msoobe is started. ServicesPipeTimeout=300000 did not fix StateRepository 7022/camsvc 7001.
**No OOBE session/desktop/taskbar/Start was reached; no taskbar/Start success is claimed.**

Evidence: `results/2027-01-01-25h2-oobe-phase6-findings.md`,
`results/2027-01-01-25h2-oobe-phase6.json`,
`results/2027-01-01-25h2-p6-preregister-analysis.txt`,
`results/2027-01-01-25h2-p6-services-timeout-*`,
`results/2027-01-01-25h2-p6-hybrid-*`.

## 2027-01-01: Phase 7 — long fresh-25H2 run launched; speedup investigation notes

**Long run (detached, running at handback):** because `win25-fresh` had been modified in Phase 6
(ServicesPipeTimeout=300000 and an interrupted-setup boot showing the “restarted unexpectedly”
dialog) and `win25-fresh2` has the partial-specialize/hybrid edits, a pristine fresh disk
**`win25-long`** was preloaded from `/home/agent/.t3/tmp/win24/ltsc-25h2.img` at chunk 1
(10373 chunks, verified) + `chunk0.bin` (no SYSTEM/SOFTWARE edits; fresh WIM state:
SystemSetupInProgress=1, OOBEInProgress=1, SetupType=1, CmdLine=oobe\windeploy.exe, no
ChildCompletion/Skip keys, SAM 8192 empty root). Existing disks (`win25-v2`, `win25-oobe`,
`win25-fresh`, `win25-fresh2`, `win24-fresh`) were left intact.

- **Launched 2027-01-01T13:21:01Z**, `--minutes 540`, q35/2 vCPU/2048 MiB/no-HPET,
  `--parallel --bare-metal`, `--port 4310`, `--cdp 9333`, `--diskname win25-long`,
  `--out /tmp/opencode/nano11-long-run` (log `/tmp/opencode/nano11-long-run/log.txt`).
  Recorded PIDs: run-fat **3571650**, long-watcher **3571839**, vga-monitor **3571840**,
  monitor.sh **3571841**. Mouse-delta keep-alive every 90 s; no Space injection.
- **First monitor samples confirmed running/progressing:** 13:21:25Z [+31s] running
  lit=9240 colours=131 instr=1204560763; 13:21:55Z [+61s] lit=9404 colours=147;
  13:22:25Z [+91s] lit=9335 colours=144; lit.log up=89/102 colours=80 (boot logo+spinner);
  watcher keepalive up=5, up=98. Left running for parent to wait on.
- **Speedup investigation (offline, `results/2027-01-01-25h2-p7-speedup-notes.txt`):**
  confirmed chain: WinRT activatable class `Windows.Internal.CapabilityAccess.Management.CapabilityProvisioning`
  has Server=camsvc (`CapabilityAccessManager.dll`, `svchost -k osprivacy -p`); 25H2 camsvc
  Start=2 and depends on `rpcss`, `staterepository`, `CoreMessagingRegistrar`; StateRepository
  (`svchost -k appmodel -p`, ServiceDll `windows.staterepository.dll`, Start=2, depends `rpcss`)
  logs SCM 7044 (taking >3 min, param2=3) then 7022 hung-on-starting, causing camsvc/AppXSVC
  7001 and a per-package DCOM 10010 CapabilityProvisioning timeout (~2–3 min). Generic
  ServicesPipeTimeout=300000 did not prevent 7044/7022. Candidate next tests on a fresh disk:
  remove `staterepository` from camsvc DependOnService (or disable camsvc so COM fails fast),
  or fix StateRepository startup (SQLite/AppRepository init or svchost group member); extra
  vCPUs are unlikely to remove wall-clock DCOM/SCM timeouts.

Evidence: `results/2027-01-01-25h2-p7-long-run.txt`,
`results/2027-01-01-25h2-p7-speedup-notes.txt`.

### Phase 7b (2027-01-01 13:25Z): offline prep for speedup disk `win25-fast` (no boot while long run active)

- Long run PID 3571650 on `win25-long` (port 4310/profile-nano11) was still active; port/profile
  were **not** touched. IdbDisk `win25-fast` preload is deferred until the long run ends
  (`/tmp/opencode/p7b-build-win25-fast.sh` ready: preload `ltsc-25h2.img` at chunk 1 as
  `win25-fast`, patch chunk0, restore original SYSTEM).
- **Primary offline edit (applied to host `ltsc-25h2.img` temporarily; original SYSTEM saved):**
  pristine SYSTEM sha256 `1803f170…b944`; `HKLM\SYSTEM\ControlSet001\Services\camsvc\Start`
  REG_DWORD 2 → **4 (disabled)**; resulting hive 9175040 B (940 diff bytes), sha256
  `29667c6c…7881a0`, read-back verified Start=4. Expected effect: `CapabilityProvisioning`
  (Server=camsvc) COM activation fails fast instead of 2–3 min DCOM 10010 timeout per package;
  AppX pre-register already tolerates that failure (packages succeed 25–40 s after timeout).
  Host image currently carries this SYSTEM; `/tmp/opencode/p7b-host-SYSTEM.orig` and
  `/tmp/opencode/p7b-restore-host-system.sh` restore it after preload. `win25-long` is unaffected.
- **Secondary variant (hive file prepared, not applied):**
  `/tmp/opencode/p7b-SYSTEM-camsvc-decoupled` (9175040 B, sha256 `a4b58fc1…3a25c`):
  camsvc `DependOnService` = `['rpcss','CoreMessagingRegistrar']` (removed `staterepository`),
  Start=2. Expected: camsvc can start despite StateRepository hang; risk: camsvc itself imports
  winsqlite3 and references StateRepository interfaces, so CapabilityProvisioning may still block.
- StateRepository hang: `svchost -k appmodel -p`, ServiceDll `windows.staterepository.dll`,
  Start=2, DependOnService `rpcss`; SCM 7044 (param2=3, >3 min) → 7022 hung-on-starting;
  ServicesPipeTimeout=300000 did not prevent it; root cause (SQLite/AppRepository init vs svchost
  group member) not yet proven.

Evidence: `results/2027-01-01-25h2-p7b-win25-fast-prep.txt`.
