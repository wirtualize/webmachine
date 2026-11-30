#!/usr/bin/env python3
"""Build the 2-vCPU evidence CD for the installed Windows guest.

Same layout as `../oobe/build-oobe-iso.py` (ISO9660 level 2 + Joliet), plus
`smp.cmd` for the CPU/desktop/NIC probe. The OOBE scripts and the pinned Intel
PRO/1000 package are included so one CD covers a re-run of either experiment.

    /tmp/opencode/isoenv/bin/python experiments/windows/smp/build-smp-iso.py \
        experiments/windows/driver/.cache/e1000-vista-x64 \
        experiments/windows/smp/wm-smp.iso
"""
import hashlib
import os
import sys
import tempfile

import pycdlib

HERE = os.path.dirname(os.path.abspath(__file__))
OOBE = os.path.normpath(os.path.join(HERE, "..", "oobe"))
LABEL = "WMSMP"
SCRIPTS = ((OOBE, "skip.cmd"), (OOBE, "diag.cmd"), (OOBE, "after.cmd"), (HERE, "smp.cmd"))
DRIVER = (
    "e1g6032e.inf",
    "e1g6032e.sys",
    "e1g6032e.cat",
    "e1000msg.dll",
    "nicinstg.dll",
    "nicco26.dll",
    "e1g6032e.din",
)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    driver_dir, output = sys.argv[1], sys.argv[2]

    # Batch files are committed with LF; cmd.exe wants CRLF, so stage a copy.
    files = []
    scratch = tempfile.mkdtemp(prefix="wm-smp-iso-")
    for directory, name in SCRIPTS:
        text = open(os.path.join(directory, name), "r", encoding="ascii", newline=None).read()
        staged = os.path.join(scratch, name)
        with open(staged, "w", encoding="ascii", newline="\r\n") as handle:
            handle.write(text)
        files.append((name, staged))
    files.append(("oobe.xml", os.path.join(OOBE, "unattend-oobe.xml")))

    present = {name.lower(): name for name in os.listdir(driver_dir)}
    seen = set()
    for name in DRIVER:
        actual = present.get(name)
        if actual is not None and os.path.isfile(os.path.join(driver_dir, actual)):
            files.append((name, os.path.join(driver_dir, actual)))
            seen.add(name)

    iso = pycdlib.PyCdlib()
    iso.new(interchange_level=2, vol_ident=LABEL, joliet=3)
    for name, full in files:
        iso.add_file(full, iso_path="/" + name.upper() + ";1", joliet_path="/" + name)
    iso.write(output)
    iso.close()

    digest = hashlib.sha256(open(output, "rb").read()).hexdigest()
    print(f"wrote {output} ({os.path.getsize(output)} bytes)")
    print(f"sha256 {digest}")
    print("files: " + ", ".join(name for name, _ in files))
    print(f"driver files present: {len(seen)}/{len(DRIVER)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
