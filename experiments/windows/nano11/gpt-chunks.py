#!/usr/bin/env python3
"""Build GPT structures for the preloaded 16 GiB disk (chunks 0 and 16383).

The disk was built MBR-first (100 MiB 0xEF ESP at LBA 2048, NTFS at 206848) and
bcdboot wrote letter-based BCD device entries (partition=E:). A GPT layout makes
bcdboot write GUID device references, matching the previously working Setup
install. The NTFS filesystem ends at sector 31 664 119, so shrinking the
partition to the last usable GPT sector (33 554 398) loses no data.

Writes two 1 MiB chunk images:
  chunk0    protective MBR + GPT header + partition entries
  chunk16383 backup partition entries + backup GPT header (last 33 sectors)

Usage: gpt-chunks.py /tmp/opencode/gpt-chunk0.bin /tmp/opencode/gpt-chunk16383.bin
"""

import binascii
import struct
import sys
import uuid

SECTOR = 512
TOTAL_SECTORS = 16 * 1024 * 1024 * 1024 // SECTOR  # 33 554 432
LAST_LBA = TOTAL_SECTORS - 1
BACKUP_HEADER_LBA = LAST_LBA
BACKUP_ENTRIES_LBA = LAST_LBA - 32
FIRST_USABLE = 34
LAST_USABLE = BACKUP_ENTRIES_LBA - 1
ENTRY_COUNT = 128
ENTRY_SIZE = 128
HEADER_SIZE = 92

ESP_TYPE = "C12A7328-F81F-11D2-BA4B-00A0C93EC93B"
DATA_TYPE = "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7"


def guid_bytes(text):
    """GPT stores the first three fields little-endian."""
    return uuid.UUID(text).bytes_le


def utf16_name(text):
    data = text.encode("utf-16-le")
    return data[:72].ljust(72, b"\0")


def entry(type_guid, unique_guid, first, last, name):
    return (
        guid_bytes(type_guid)
        + guid_bytes(unique_guid)
        + struct.pack("<QQQ", first, last, 0)
        + utf16_name(name)
    )


def crc32(data):
    return binascii.crc32(data) & 0xFFFFFFFF


def header(current, backup, entries_lba, entries, disk_guid):
    body = struct.pack(
        "<8sIIIIQQQQ16sQIII",
        b"EFI PART",
        0x00010000,
        HEADER_SIZE,
        0,
        0,
        current,
        backup,
        FIRST_USABLE,
        LAST_USABLE,
        disk_guid,
        entries_lba,
        ENTRY_COUNT,
        ENTRY_SIZE,
        crc32(entries),
    )
    assert len(body) == HEADER_SIZE
    body = body[:16] + struct.pack("<I", 0) + body[20:]
    head = body[:16] + struct.pack("<I", crc32(body)) + body[20:]
    return head.ljust(SECTOR, b"\0")


def main():
    out0, out_last = sys.argv[1], sys.argv[2]
    disk_guid = uuid.uuid4().bytes
    entries = (
        entry(ESP_TYPE, str(uuid.uuid4()), 2048, 206847, "EFI System Partition")
        + entry(DATA_TYPE, str(uuid.uuid4()), 206848, LAST_USABLE, "Basic data partition")
    ).ljust(ENTRY_COUNT * ENTRY_SIZE, b"\0")
    assert len(entries) == ENTRY_COUNT * ENTRY_SIZE

    mbr = bytearray(SECTOR)
    mbr[446:462] = struct.pack("<BBBBBBBBII", 0x00, 0x00, 0x02, 0x00, 0xEE, 0xFF, 0xFF, 0xFF, 1, min(TOTAL_SECTORS - 1, 0xFFFFFFFF))
    mbr[510:512] = b"\x55\xAA"

    primary = header(1, BACKUP_HEADER_LBA, 2, entries, disk_guid)
    backup = header(BACKUP_HEADER_LBA, 1, BACKUP_ENTRIES_LBA, entries, disk_guid)

    chunk0 = bytearray(1024 * 1024)
    chunk0[0:512] = mbr
    chunk0[512:1024] = primary
    chunk0[1024 : 1024 + len(entries)] = entries
    open(out0, "wb").write(chunk0)

    last = bytearray(1024 * 1024)
    last_start = (TOTAL_SECTORS - 2048) * SECTOR
    entries_off = BACKUP_ENTRIES_LBA * SECTOR - last_start
    header_off = BACKUP_HEADER_LBA * SECTOR - last_start
    last[entries_off : entries_off + len(entries)] = entries
    last[header_off : header_off + SECTOR] = backup
    open(out_last, "wb").write(last)

    print(f"disk guid {uuid.UUID(bytes=disk_guid)}")
    print(f"entries crc {crc32(entries):#010x} header crc {crc32(primary[:92]):#010x}")
    print(f"wrote {out0} and {out_last}")


if __name__ == "__main__":
    main()
