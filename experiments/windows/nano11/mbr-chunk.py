#!/usr/bin/env python3
"""Build an MBR boot chunk for the preloaded disk with one active partition.

BIOS boot (SeaBIOS + bootmgr + winload.exe) needs an MBR whose active
partition holds the boot files. The default layout is the 16 GiB nano11 disk
built for UEFI (100 MiB 0xEF ESP at LBA 2048 + NTFS at 206848); pass --start
and --sectors for other layouts, e.g. a single LTSC partition at LBA 2048.

CHS fields are computed with 255 heads / 63 sectors per track because the
Microsoft MBR/VBR code uses them; end cylinders beyond 1023 are clamped.

Usage:
  mbr-chunk.py OUT [--zero ZERO] [--start 2048] [--sectors N]
              [--total-sectors M] [--signature HEX] [--second-start S]
              [--second-sectors N] [--active 1|2]
"""

import argparse
import struct


def chs(lba, heads=255, spt=63):
    c = lba // (heads * spt)
    rem = lba % (heads * spt)
    h = rem // spt
    s = rem % spt + 1
    if c > 1023:
        return (0xFE, 0xFF, 0xFF)
    return (h, (s & 0x3F) | ((c >> 8) << 6), c & 0xFF)


def entry(status, ptype, start, sectors):
    return bytes([status, *chs(start), ptype, *chs(start + sectors - 1)]) + struct.pack("<II", start, sectors)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--zero", help="also write a zeroed 1 MiB chunk here (clears an old GPT backup)")
    ap.add_argument("--start", type=int, default=206848)
    ap.add_argument("--sectors", type=int, default=None)
    ap.add_argument("--total-sectors", type=int, default=33554432)
    ap.add_argument("--signature", default="F14ACC31")
    ap.add_argument("--second-start", type=int, default=2048, help="first partition (ESP) start, or -1 for none")
    ap.add_argument("--second-sectors", type=int, default=204800)
    ap.add_argument("--active", type=int, default=1, choices=[1, 2])
    args = ap.parse_args()

    total = args.total_sectors
    sectors = args.sectors if args.sectors else total - args.start
    mbr = bytearray(1024 * 1024)
    mbr[440:444] = struct.pack("<I", int(args.signature, 16))
    slot = 446
    if args.second_start >= 0:
        mbr[slot : slot + 16] = entry(0x00, 0xEF, args.second_start, args.second_sectors)
        slot += 16
        first = False
    else:
        first = True
    active1 = 0x80 if (args.active == 1 and first) else 0x00
    active2 = 0x80 if (args.active == 1 and not first) or (args.active == 2 and not first) else 0x00
    if first:
        mbr[slot : slot + 16] = entry(0x80 if args.active == 1 else 0x00, 0x07, args.start, sectors)
    else:
        mbr[slot : slot + 16] = entry(0x80 if args.active == 2 else 0x00, 0x07, args.start, sectors)
    mbr[510:512] = b"\x55\xAA"
    open(args.out, "wb").write(mbr)
    print(f"wrote {args.out}: p at {args.start} +{sectors} sectors, total {total}, active {args.active}")
    if args.zero:
        open(args.zero, "wb").write(bytes(1024 * 1024))
        print(f"wrote zeroed {args.zero}")


if __name__ == "__main__":
    main()
