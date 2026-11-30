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
