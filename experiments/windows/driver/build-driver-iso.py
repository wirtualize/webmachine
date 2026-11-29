#!/usr/bin/env python3
"""Build a tiny ISO9660 level 2 + Joliet CD holding the Intel PRO/1000 driver.

Windows mounts the CD as CDFS; pnputil reads the .inf/.sys/.cat from it. The
files are the ones `fetch-driver.mjs` extracted from the pinned Microsoft
Update Catalog CAB (see that script for the source and SHA-256).

    /tmp/opencode/isoenv/bin/python experiments/windows/driver/build-driver-iso.py \
        experiments/windows/driver/.cache/e1000-vista-x64 \
        experiments/windows/driver/e1000-driver.iso

Requires pycdlib (the same dependency as experiments/windows/media/). The ISO
is gitignored: it contains Intel/Microsoft driver binaries.
"""
import hashlib
import os
import sys

import pycdlib

LABEL = "E1000DRV"
# The INF needs its .sys and catalog; the message/co-installer DLLs are part of
# the package and are copied for completeness.
INCLUDE = (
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
    source, output = sys.argv[1], sys.argv[2]
    present = {name.lower(): name for name in os.listdir(source)}
    files = []
    for name in INCLUDE:
        actual = present.get(name)
        if actual is not None and os.path.isfile(os.path.join(source, actual)):
            files.append((actual, os.path.join(source, actual)))
        elif name in ("e1g6032e.inf", "e1g6032e.sys", "e1g6032e.cat"):
            print(f"missing required {name} in {source}; run fetch-driver.mjs first", file=sys.stderr)
            return 1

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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
