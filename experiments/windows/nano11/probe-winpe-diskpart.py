#!/usr/bin/env python3
"""Build a boot.wim that proves whether a WinPE reaches user mode.

Applies a `boot.wim` image with wimlib-imagex, adds a `winpeshl.ini` that runs
`cmd.exe /c wmprobe.cmd`, and re-captures the WIM with a boot index. The probe
runs `wpeinit`, then `diskpart` (select disk 1 / clean / create / format NTFS /
assign C) and writes `C:\\WMPROBE.TXT` on the target disk. If the target
IdbDisk grows while the media disk did not change, the WinPE kernel reached
user mode and its storage stack works; if it does not, the kernel did not.

The WIM must be captured with `--boot` (Boot Index > 0): without it, bootmgr
rejects the ramdisk with `0xc0000487` at `\\windows\\system32\\boot\\winload.efi`
(measured). A WIM may hold several images (`wimlib-imagex info`); the bootable
one (highest boot index, e.g. tiny10's "Microsoft Windows Setup (x64)") is the
right input, not image 1 blindly.

Usage (wimlib-imagex 1.14.5; the extracted deb used here lives outside git):

    export LD_LIBRARY_PATH=/tmp/opencode/wimtools/root/usr/lib/x86_64-linux-gnu
    python3 experiments/windows/nano11/probe-winpe-diskpart.py \
        /home/agent/.cache/wm-nano11/nano11-boot.wim 1 \
        /home/agent/.cache/wm-nano11/nano11-probe-diskpart.wim

Then build a boot-only FAT medium with the result as sources/boot.wim:

    python3 experiments/windows/media/build-fat-media.py ISO OUT.img \
        --replace CACHE/nano11-probe-diskpart.wim:sources/boot.wim \
        --exclude sources/install.esd --cluster-kib 8 --no-verify
"""

import argparse
import os
import shutil
import subprocess
import sys
import tempfile

WINPESHL = "[LaunchApps]\n%SYSTEMROOT%\\System32\\cmd.exe, /c %SYSTEMROOT%\\System32\\wmprobe.cmd\n"
WMPROBE_CMD = """@echo off
wpeinit
diskpart /s %SYSTEMROOT%\\System32\\wmprobe.txt
if exist C:\\ echo WMPROBE-DONE> C:\\WMPROBE.TXT
if exist C:\\ dir C:\\ >> C:\\WMPROBE.TXT
"""
WMPROBE_TXT = """select disk 1
clean
create partition primary
format fs=ntfs quick label=WMPROBE
assign letter=C
"""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("wim", help="source boot.wim")
    parser.add_argument("index", type=int, help="image index to probe (the boot index from `wimlib-imagex info`)")
    parser.add_argument("output", help="probe boot.wim to write")
    parser.add_argument("--wimlib", default=os.environ.get("WIMLIB", "wimlib-imagex"))
    args = parser.parse_args()

    work = tempfile.mkdtemp(prefix="wm-winpe-probe-")
    try:
        subprocess.run([args.wimlib, "apply", args.wim, str(args.index), work, "--no-acls"], check=True)
        system32 = os.path.join(work, "Windows", "System32")
        if not os.path.isdir(system32):
            raise SystemExit(f"{work} does not look like a WinPE image")
        with open(os.path.join(system32, "winpeshl.ini"), "w", newline="\r\n") as handle:
            handle.write(WINPESHL)
        with open(os.path.join(system32, "wmprobe.cmd"), "w", newline="\r\n") as handle:
            handle.write(WMPROBE_CMD)
        with open(os.path.join(system32, "wmprobe.txt"), "w", newline="\r\n") as handle:
            handle.write(WMPROBE_TXT)
        subprocess.run(
            [args.wimlib, "capture", work, args.output, "Windows Setup", "WinPE diskpart probe",
             "--compress=LZX", "--threads=2", "--boot"],
            check=True,
        )
        info = subprocess.run([args.wimlib, "info", args.output], check=True, capture_output=True, text=True).stdout
        boot = [line for line in info.splitlines() if "Boot Index" in line]
        print(f"wrote {args.output}: {os.path.getsize(args.output)} bytes ({(boot or ['Boot Index: ?'])[0].strip()})")
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
