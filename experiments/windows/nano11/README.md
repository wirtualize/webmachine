# nano11 under v64: the q35 stall was the streaming CD

Status 2026-11-30. The earlier research (`docs/research/nano11-boot.md`) found
that q35 + OVMF stopped yielding at the TianoCore logo/BDS and classified it as
a possible q35 platform defect. That measurement used the full 2.3 GB nano11
ISO as an **asynchronous HTTP Range CD**.

The UEFI path has since changed: for OVMF the SDK loads the CD synchronously
(OVMF's ATAPI driver deadlocks on the lazy Range CD). The full 2.3 GB image
does not fit a synchronous load, so this experiment extracted the boot files
and `sources/boot.wim` into a 598 MB ISO9660 level 2 + Joliet image with both
El Torito entries and booted it on q35 + OVMF.

## Result

- **q35 + OVMF + synchronous 598 MB CD reached BDS in ~4.5 minutes**, page
  responsive, serial active, canvas 1280×800. No TianoCore-logo freeze, no
  blocked `page.evaluate`, no crash. BDS tried `Boot0001` (the CD), OVMF's
  ATAPI start **timed out**, and it fell through to the UEFI Shell.
- The original 2.3 GB ISO loaded synchronously never left “loading v64 and
  compiling wasm” in 9 minutes even with a 512 MiB guest.
- Running `fs0:\efi\boot\bootx64.efi` by hand returned to the Shell without a
  Windows loader: this hand-built trimmed medium is incomplete (the boot
  manager expects the full BCD/media tree). It is a BDS/CD experiment, not a
  bootable installer; the correct El Torito catalog (BIOS 8 sectors, UEFI
  platform 0xEF) still times out on the CD start.

Conclusion: for this configuration the **q35 platform-defect classification is
superseded**; the stall was tied to the streaming CD. The remaining nano11
blockers are the synchronous-load size limit (needs a trimmed, complete
install medium or a streaming OVMF CD) and WinPE's inability to read the UDF
tree, not q35 itself.

## Update 2026-11-30: the throughput reading was wrong

The FAT-ESP path (`FAT-MEDIA.md`) boots bootmgfw, the BCD and winload, and a
valid 300 MiB probe WIM shows OVMF/bootmgr read a WIM at **~11–17 MB/s on
q35** (28 s / 18 s for 314 MB) and **~3.9 MB/s on i440fx/IDE** (80 s), so the
real 579 MB `boot.wim` is read in **34–52 s**, not tens of minutes. A zero or
truncated WIM fails in two seconds without being read, which is why the earlier
stub was only a boot-stack probe, not a throughput probe. `wimlib-imagex` trims
the WIM from 579 MB to 284 MB (315 MB once the inbox drivers are restored:
WinPE loads `ndis.sys` even with no NIC), but the **real** WinPE still paints
nothing but the TianoCore logo and writes nothing to the target IdbDisk for 15+
minutes on q35 (1 and 2 vCPU, `x86-64-v2`) and i440fx/IDE. The open blocker is
now the post-handoff winload/WinPE phase, not the FAT/AHCI read. Setup UI and
install remain unclaimed. See `FAT-MEDIA.md` and
`results/2026-11-30-throughput-and-minimal-wim.json`.

## Update 2026-11-30: 25H2 WinPE is the blocker, not v64's UEFI handoff

The discriminator is measured (`FAT-MEDIA.md`, "Discriminator 2026-11-30"): a
**tiny10 (Windows 10 19044) WinPE booted from the same FAT ESP under OVMF
q35/AHCI, 1 vCPU, 2048 MiB, no CD, and painted the Windows Setup language
page at +181 s** — full-screen background at +151 s, machine running at +31 s.
The identical medium with the 25H2 `boot.wim` stayed on the TianoCore logo for
15–35 minutes and wrote nothing. Feeding nano11's `install.esd` + source tree
to the tiny10 WinPE reached "Setup is starting" (+188 s) and then Windows 10
Setup's *Load driver / media driver missing* page (+489 s) without touching
the target disk, i.e. the old Setup rejects the 25H2 source tree. So the
remaining blocker is the **Windows 11 25H2 WinPE kernel itself**.

A winpeshl→cmd→`diskpart` probe (`probe-winpe-diskpart.py`) proves how far:
the same instrumentation writes 4.3 MB to the target from the 19044 WinPE at
+543 s, while the identically instrumented 25H2 `boot.wim` never starts user
mode (TianoCore logo from +36 s to +306 s, target store 72 KiB). The stall is
before WinPE user mode in the 25H2 kernel/handoff path. On the same FAT ESP the
full tiny10 tree also consumes the answer file, partitions the target and
reaches "Copying Windows files (0%)" at +740 s.

## Reproduce

```bash
pip install pycdlib
python3 experiments/windows/nano11/trim-iso.py \
  /home/agent/assets/nano11-25h2.iso /tmp/nano11-trim.iso
# serve it from apps/web/public (gitignored) and open:
# /windows.html?uefi=1&machine=q35&cpus=2&mem=1536&disk=0&iso=/nano11-trim.iso
```

Evidence: `results/2026-11-30-nano11-sync-trim.json` and the three screenshots.
The ISOs are not committed.
