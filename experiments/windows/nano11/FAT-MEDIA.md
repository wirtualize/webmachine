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

## Limits

- The media image is held in guest memory; with 2048 MiB of guest RAM the
  browser process needs roughly 6 GB. Host free space must cover the 40 GiB
  sparse IdbDisk (written chunks only, ~8–9 GB for nano11).
- **Throughput is the current blocker.** bootmgr reads the WIM through the
  emulated AHCI/FAT path at a rate that puts WinPE beyond a 20–30 min window,
  and Setup would then read another 1.6 GB. A faster medium or a smaller
  boot.wim is needed for a full install inside a bounded run.
- No TPM 2.0 and no Secure Boot in this run. The answer file sets
  `BypassTPMCheck`, `BypassSecureBootCheck`, `BypassRAMCheck` and
  `BypassCPUCheck`; a Secure Boot/TPM proof is separate work.
