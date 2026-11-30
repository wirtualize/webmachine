#!/usr/bin/env python3
"""Trim a Windows Setup boot.wim to a minimal WinPE that can still run Setup.

The stock nano11 (Windows 11 25H2) ``sources/boot.wim`` is 579 MiB because the
Setup image carries far more than the WinPE boot path needs: 32-bit support
(``SysWOW64``), the side-by-side store, PXE/DVD boot file sets, every locale,
WMI, the servicing stack and a shelf of network/HBA drivers. Under v64 the
whole WIM is read through the emulated AHCI/FAT path before WinPE starts, so
every megabyte removed is boot time saved.

This script operates on a directory produced by::

    wimlib-imagex apply sources/boot.wim 1 <root>

deletes the documented sets below and reports the savings. The caller then
captures the trimmed tree with ``wimlib-imagex capture`` (see the companion
``--capture`` flag, which shells out to wimlib).

Deletion policy (level "setup", the default):

  * whole directories: ``Windows/Boot/{PXE,PXE_EX,DVD_EX,EFI_EX,Fonts_EX,PCAT,Misc}``,
    ``Windows/SysWOW64``, ``Windows/System32/{DriverStore,wbem,Speech,Dism,Recovery}``,
    ``Windows/Speech``, ``Windows/servicing``, ``Windows/{DiagTrack,Logs,Vss,security,schemas,apppatch,Microsoft.NET}``
  * locales: ``Windows/Globalization`` and ``Windows/Fonts`` except en-US /
    Segoe UI variants
  * files: ``ntkrla57.exe`` (the LA57 kernel), the JScript/Chakra engines,
    diagtrack/SRH/esent
  * drivers: NIC and HBA kernel drivers (no NIC is attached and storahci is
    boot-critical and kept)

Level "aggressive" additionally removes the whole ``Windows/WinSxS`` store.
WinSxS content is hardlinked into System32, so only the unshared bytes
(~369 MiB uncompressed on this image) go away. If Setup stops working after
that level, restore WinSxS first when bisecting.

Nothing here deletes user data: the tool only ever touches a directory that
was itself unpacked from the WIM. Windows binaries are never committed; this
script and its JSON report are.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time

DIRS = [
    "Windows/Boot/PXE", "Windows/Boot/PXE_EX", "Windows/Boot/DVD_EX",
    "Windows/Boot/EFI_EX", "Windows/Boot/Fonts_EX", "Windows/Boot/PCAT",
    "Windows/Boot/Misc",
    "Windows/SysWOW64",
    "Windows/System32/DriverStore", "Windows/System32/wbem",
    "Windows/System32/Speech", "Windows/System32/Dism",
    "Windows/System32/Recovery", "Windows/Speech", "Windows/servicing",
    "Windows/DiagTrack", "Windows/Logs", "Windows/Vss", "Windows/security",
    "Windows/schemas", "Windows/apppatch", "Windows/Microsoft.NET",
]
# "minimal" keeps every component whose absence could plausibly stall WinPE
# init (WMI/CBS/DISM/PnP driver store); it only drops the side-by-side store,
# 32-bit support, spare boot file sets and bitmap fonts.
MINIMAL_DIRS = [
    "Windows/Boot/PXE", "Windows/Boot/PXE_EX", "Windows/Boot/DVD_EX",
    "Windows/Boot/EFI_EX", "Windows/Boot/Fonts_EX", "Windows/Boot/PCAT",
    "Windows/Boot/Misc",
    "Windows/SysWOW64",
    "Windows/DiagTrack", "Windows/Logs", "Windows/Vss", "Windows/security",
    "Windows/schemas", "Windows/apppatch", "Windows/Microsoft.NET",
]
AGGRESSIVE_DIRS = ["Windows/WinSxS"]
FILES = [
    "Windows/System32/ntkrla57.exe",
    "Windows/System32/jscript9.dll",
    "Windows/System32/jscript9Legacy.dll",
    "Windows/System32/Chakra.dll",
    "Windows/System32/diagtrack.dll",
    "Windows/System32/SRH.dll",
    "Windows/System32/esent.dll",
]
# NIC/HBA drivers: no NIC is attached and the boot-critical storage stack
# (acpi, pci, storport, storahci, disk, classpnp, partmgr, volmgr, volsnap,
# mountmgr, fltmgr, fat, ntfs) is untouched.
DRIVER_GLOBS = ["bfad*", "bfadfcoe*", "cht4vx64*", "ql*", "evbd*", "evbda*",
                "qevbda*", "mlx4*", "mlx5*", "ndis*", "http*", "tcpip*",
                "netbios*", "msnwsv*", "rdbss*", "csc*", "mrxsmb*"]
# Fonts the Setup UI needs: Segoe UI faces (and the Raster/Console fallbacks).
FONT_KEEP_PREFIXES = ("segoeui", "segoeui*", "segoeui**", "seguis", "segui",
                      "tahoma", "tahomabd", "arial", "arialbd", "msjh", "msyh", "malgun", " Yu Gothic", "YuGoth")


def du(path):
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def remove(path, report, note):
    if not os.path.lexists(path):
        report.setdefault("missing", []).append(path)
        return 0
    size = du(path) if os.path.isdir(path) and not os.path.islink(path) else os.lstat(path).st_size
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)
    report["removed"].append({"path": path, "bytes": size, "note": note})
    return size


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("root", help="directory produced by wimlib-imagex apply")
    parser.add_argument("--level", choices=["minimal", "setup", "aggressive"], default="setup")
    parser.add_argument("--report", help="write a JSON report here")
    parser.add_argument("--capture", help="capture the trimmed tree into this WIM")
    parser.add_argument("--wimlib", default="wimlib-imagex", help="wimlib-imagex binary")
    parser.add_argument("--image-name", default="Microsoft Windows Setup (amd64)")
    args = parser.parse_args()

    started = time.time()
    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        sys.exit(f"root does not exist: {root}")

    report = {"schema": 1, "root": root, "level": args.level, "removed": [], "missing": []}
    before = du(root)

    for path in (MINIMAL_DIRS if args.level == "minimal" else DIRS):
        remove(os.path.join(root, *path.split("/")), report, "dir")
    drivers = os.path.join(root, "Windows/System32/drivers")
    if args.level == "aggressive":
        # WinPE loads ndis.sys even with no NIC attached, so the driver shelf
        # is only fair game after a level-"setup" boot works.
        for path in FILES:
            remove(os.path.join(root, *path.split("/")), report, "file")
        if os.path.isdir(drivers):
            for name in sorted(os.listdir(drivers)):
                if any(name.startswith(prefix.rstrip("*")) for prefix in DRIVER_GLOBS):
                    remove(os.path.join(drivers, name), report, "driver")
    fonts = os.path.join(root, "Windows/Fonts")
    if os.path.isdir(fonts):
        for name in sorted(os.listdir(fonts)):
            keep = any(name.lower().startswith(prefix.lower().rstrip("*")) for prefix in FONT_KEEP_PREFIXES)
            if not keep:
                remove(os.path.join(fonts, name), report, "font")
    glob_dir = os.path.join(root, "Windows/Globalization")
    if os.path.isdir(glob_dir):
        for name in sorted(os.listdir(glob_dir)):
            if name.lower() not in ("en-us", "english"):
                remove(os.path.join(glob_dir, name), report, "locale")
    if args.level == "aggressive":
        for path in AGGRESSIVE_DIRS:
            remove(os.path.join(root, *path.split("/")), report, "aggressive dir")

    after = du(root)
    report["bytesBefore"] = before
    report["bytesAfter"] = after
    report["bytesRemoved"] = before - after
    report["seconds"] = round(time.time() - started, 1)

    if args.capture:
        command = [
            args.wimlib, "capture", root, args.capture, args.image_name,
            "--compress=LZX", "--boot", "--check",
        ]
        print("[minimize-bootwim] " + " ".join(command), flush=True)
        result = subprocess.run(command)
        if result.returncode != 0:
            sys.exit(f"wimlib-imagex capture failed with {result.returncode}")
        report["capturedWim"] = os.path.abspath(args.capture)
        report["capturedWimBytes"] = os.path.getsize(args.capture)

    print(json.dumps({key: value for key, value in report.items() if key not in ("removed", "missing")}, indent=2))
    print(f"removed {before - after} of {before} bytes ({len(report['removed'])} entries)")
    if args.report:
        with open(args.report, "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
            handle.write("\n")
        print(f"report: {args.report}")


if __name__ == "__main__":
    main()
