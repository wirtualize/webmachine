#!/usr/bin/env python3
"""Build the OOBE-completion tool CD for the installed Windows guest.

The CD is ISO9660 level 2 + Joliet, like the e1000 driver CD, and holds:

  skip.cmd           create local admin `wm` + mark OOBE finished (registry)
  diag.cmd           dump pre-reboot evidence, upload it to the host collector
  after.cmd          run once at first logon: dump the session, upload it
  oobe.xml           oobeSystem answer file (sysprep fallback)
  OOBE.XML/UNATTEND  same file under the names the log suggests
  e1g6032e.*         the pinned Intel PRO/1000 driver package (optional
                     re-install if the driver store did not persist)

The driver binaries come from `../driver/fetch-driver.mjs`; the ISO is
gitignored.

    /tmp/opencode/isoenv/bin/python experiments/windows/oobe/build-oobe-iso.py \
        experiments/windows/driver/.cache/e1000-vista-x64 \
        experiments/windows/oobe/wm-oobe.iso
"""
import hashlib
import os
import sys
import tempfile

import pycdlib

HERE = os.path.dirname(os.path.abspath(__file__))
LABEL = "WMOOBE"
SCRIPTS = ("skip.cmd", "diag.cmd", "after.cmd")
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
    scratch = tempfile.mkdtemp(prefix="wm-oobe-iso-")
    for name in SCRIPTS:
        text = open(os.path.join(HERE, name), "r", encoding="ascii", newline=None).read()
        staged = os.path.join(scratch, name)
        with open(staged, "w", encoding="ascii", newline="\r\n") as handle:
            handle.write(text)
        files.append((name, staged))
    files.append(("oobe.xml", os.path.join(HERE, "unattend-oobe.xml")))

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
