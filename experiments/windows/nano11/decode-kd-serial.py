#!/usr/bin/env python3
"""Decode the kernel debugger's serial stream captured from v64's UART.

run-fat writes `serial.hex` when the page's `__wmSerialCapture` hook exists
(the WM-SERIAL-CAPTURE change in v64's src/uart.js). With `debug on` in the
BIOS BCD, a Windows bugcheck sends DBGKD packets to COM1 and waits for a
debugger instead of resetting; the payload carries the bugcheck text and the
exception/state record.

KD packets (windbg's kdproto.h):

    ULONG  PacketLeader   0x30303030 ("0000")
    USHORT PacketType     0 unused, 1 free, 2 command, 3 state-change,
                          4 data, 5 breakpoint
    USHORT ByteCount      payload length
    ULONG  PacketId
    ULONG  Checksum       16-bit sum of the payload, 32-bit field

Usage:
    decode-kd-serial.py serial.hex [--strings]
"""

import sys
from pathlib import Path

LEADER = b"0000"
TYPES = {
    0: "unused",
    1: "free",
    2: "command",
    3: "state-change",
    4: "data",
    5: "breakpoint",
}


def read_bytes(path: Path) -> bytes:
    data = path.read_bytes().strip()
    if all(chr(b) in "0123456789abcdefABCDEF\r\n" for b in data) and len(data) % 2 == 0:
        text = "".join(chr(b) for b in data if chr(b) not in "\r\n")
        if len(text) % 2 == 0:
            return bytes.fromhex(text)
    return data


def printable_runs(blob: bytes, minimum: int = 4) -> list[str]:
    runs, current = [], bytearray()
    for byte in blob:
        if 0x20 <= byte < 0x7F or byte in (0x09, 0x0A, 0x0D):
            current.append(byte)
        else:
            if len(current) >= minimum:
                runs.append(current.decode("ascii", "replace"))
            current = bytearray()
    if len(current) >= minimum:
        runs.append(current.decode("ascii", "replace"))
    return runs


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    blob = read_bytes(Path(argv[1]))
    print(f"{len(blob)} bytes")

    packets, cursor = [], 0
    while True:
        at = blob.find(LEADER, cursor)
        if at < 0 or at + 16 > len(blob):
            break
        packet_type, byte_count = int.from_bytes(blob[at + 4 : at + 6], "little"), int.from_bytes(
            blob[at + 6 : at + 8], "little"
        )
        packet_id = int.from_bytes(blob[at + 8 : at + 12], "little")
        checksum = int.from_bytes(blob[at + 12 : at + 16], "little")
        payload = blob[at + 16 : at + 16 + byte_count]
        if len(payload) != byte_count:
            break
        packets.append((at, packet_type, packet_id, checksum, payload))
        cursor = at + 16 + byte_count
        if cursor >= len(blob):
            break

    print(f"{len(packets)} KD packet(s)")
    for at, packet_type, packet_id, checksum, payload in packets:
        kind = TYPES.get(packet_type, f"type-{packet_type}")
        print(f"\n@{at:08x} type={kind} id={packet_id} bytes={len(payload)} checksum=0x{checksum:08x}")
        for offset in range(0, min(len(payload), 256), 16):
            chunk = payload[offset : offset + 16]
            hexed = " ".join(f"{b:02x}" for b in chunk)
            text = "".join(chr(b) if 0x20 <= b < 0x7F else "." for b in chunk)
            print(f"  +{offset:04x}  {hexed:<47}  {text}")
        for run in printable_runs(payload):
            print(f"  text: {run!r}")

    print("\nprintable runs in the whole stream:")
    for run in printable_runs(blob, 6):
        print(f"  {run!r}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
