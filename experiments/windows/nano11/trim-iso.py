#!/usr/bin/env python3
"""Build a small boot-only nano11 ISO for the v64 UEFI/CD experiment.

The full nano11 ISO is 2.3 GB. v64's UEFI path loads the CD synchronously
(workaround for OVMF's ATAPI deadlock on a lazily loaded Range CD), so the
full image does not fit the wasm32 address space with a useful guest. This
script extracts the UEFI/BIOS boot files and ``sources/boot.wim`` from the
original UDF ISO and rebuilds a ~600 MB ISO9660 level 2 + Joliet image with
both El Torito entries.

It is a research tool, not a supported installer builder: the resulting ISO is
enough to exercise OVMF BDS and reach the UEFI Shell, but the hand-built tree
is not a complete Windows install medium (the boot manager returned to the
Shell in the measured run).

    pip install pycdlib
    python3 trim-iso.py /home/agent/assets/nano11-25h2.iso /tmp/nano11-trim.iso
"""
import argparse
import os
import re
import shutil
import sys
import tempfile

try:
    import pycdlib
except ImportError:
    sys.exit("pycdlib is required: pip install pycdlib")


def udf_name(entry):
    return entry.file_identifier().decode("utf-16-be", "ignore").replace("\x00", "")


def extract_tree(iso, source, destination, include_wim=True):
    os.makedirs(destination, exist_ok=True)

    def walk(path):
        os.makedirs(os.path.join(destination, path.lstrip("/")), exist_ok=True)
        for entry in iso.list_children(udf_path=path):
            if entry is None:
                continue
            name = udf_name(entry)
            child = path.rstrip("/") + "/" + name
            target = os.path.join(destination, child.lstrip("/"))
            if entry.is_dir():
                os.makedirs(target, exist_ok=True)
                walk(child)
            else:
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with open(target, "wb") as handle:
                    iso.get_file_from_iso_fp(handle, udf_path=child)

    for directory in ("/boot", "/efi"):
        walk(directory)
    paths = ["/bootmgr", "/bootmgr.efi", "/setup.exe"]
    if include_wim:
        paths.append("/sources/boot.wim")
    for path in paths:
        target = os.path.join(destination, path.lstrip("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            iso.get_file_from_iso_fp(handle, udf_path=path)


def sanitize(relative):
    """Map a Joliet path to an ISO9660 D1 name (the Joliet tree keeps the real one)."""
    parts = []
    for segment in relative.split("/"):
        base, dot, extension = segment.rpartition(".")
        if dot:
            base = base.upper()[:24]
            extension = extension.upper()[:8]
            parts.append(re.sub(r"[^A-Z0-9_]", "_", base) + "." + re.sub(r"[^A-Z0-9_]", "_", extension))
        else:
            parts.append(re.sub(r"[^A-Z0-9_]", "_", segment.upper())[:31])
    return "/".join(parts)


def build(tree, output):
    iso = pycdlib.PyCdlib()
    iso.new(interchange_level=2, joliet=3, vol_ident="NANO11TRIM")
    for directory, _, files in os.walk(tree):
        relative = os.path.relpath(directory, tree)
        relative = "" if relative == "." else relative
        # Secure Boot policy files have GUID names that violate ISO9660 D1 and
        # are not needed to reach BDS.
        if "cipolicies" in relative:
            continue
        if relative:
            iso.add_directory("/" + sanitize(relative), joliet_path="/" + relative)
        for name in sorted(files):
            path = os.path.join(relative, name) if relative else name
            if "cipolicies" in path:
                continue
            iso.add_file(
                os.path.join(tree, path),
                "/" + sanitize(path),
                joliet_path="/" + path,
            )
    iso.add_eltorito("/" + sanitize("boot/etfsboot.com"), boot_load_size=None, media_name="noemul")
    # `efi=True` sets the section's platform ID to 0xEF; passing platform_id
    # only affects the initial (BIOS) catalog entry in pycdlib.
    iso.add_eltorito(
        "/" + sanitize("efi/microsoft/boot/efisys.bin"),
        boot_load_size=None,
        media_name="noemul",
        efi=True,
    )
    iso.write(output)
    iso.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="nano11 UDF ISO")
    parser.add_argument("output", help="trimmed ISO to write")
    parser.add_argument("--keep-tree", help="directory to keep the extracted tree in")
    parser.add_argument("--no-wim", action="store_true", help="omit sources/boot.wim (CD-start probe only)")
    parser.add_argument(
        "--startup",
        action="store_true",
        help="add startup.nsh that runs fs0:\\efi\\boot\\bootx64.efi (Shell fallback)",
    )
    args = parser.parse_args()

    temporary = None
    tree = args.keep_tree
    if not tree:
        temporary = tempfile.mkdtemp(prefix="nano11-trim-")
        tree = os.path.join(temporary, "tree")
    try:
        iso = pycdlib.PyCdlib()
        iso.open(args.source)
        extract_tree(iso, args.source, tree, include_wim=not args.no_wim)
        iso.close()
        if args.startup:
            with open(os.path.join(tree, "startup.nsh"), "w", encoding="ascii") as handle:
                handle.write("fs0:\\efi\\boot\\bootx64.efi\n")
        build(tree, args.output)
        print(f"{args.output}: {os.path.getsize(args.output)} bytes")
    finally:
        if temporary:
            shutil.rmtree(temporary, ignore_errors=True)


if __name__ == "__main__":
    main()
