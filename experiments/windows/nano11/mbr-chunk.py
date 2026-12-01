#!/usr/bin/env python3
"""Build an MBR chunk for the preloaded disk with the NTFS partition active.

BIOS boot (SeaBIOS + bootmgr.exe + winload.exe) needs an MBR whose active
partition holds the boot files. The layout matches the disk built for UEFI:
p1 is the 100 MiB ESP at LBA 2048 (kept, unused by BIOS), p2 the NTFS volume
at LBA 206848 marked active. The GPT backup in the last MiB is zeroed.

Usage: mbr-chunk.py /tmp/opencode/mbr-chunk0.bin /tmp/opencode/zero-last.bin
"""

import struct
import sys

SECTOR = 512
TOTAL = 16 * 1024 * 1024 * 1024 // SECTOR


def part(status, ptype, start, sectors):
    return struct.pack("<BBBBBBBBII", status, 0x00, 0x02, 0x00, ptype, 0xFF, 0xFF, 0xFF, start, sectors)


def main():
    out, zero = sys.argv[1], sys.argv[2]
    mbr = bytearray(1024 * 1024)
    mbr[440:444] = struct.pack("<I", 0xF14ACC31)  # keep the original disk signature
    mbr[446:462] = part(0x00, 0xEF, 2048, 204800)
    mbr[462:478] = part(0x80, 0x07, 206848, TOTAL - 206848)
    mbr[510:512] = b"\x55\xAA"
    open(out, "wb").write(mbr)
    open(zero, "wb").write(bytes(1024 * 1024))
    print(f"wrote {out} (p1 ESP 0xEF, p2 NTFS active) and {zero}")


if __name__ == "__main__":
    main()
