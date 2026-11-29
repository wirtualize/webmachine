#!/usr/bin/env python3
"""Rebuild a UDF-only Windows installation ISO with a real ISO9660+Joliet tree.

The tiny10 23H2 and Windows 10 22H2 images staged for the v64 experiment are
UDF-only repacks: their ISO9660 root holds no files, so WinPE (which mounts the
disc as ISO9660/CDFS and has no UDF service in the stripped image) cannot read
``sources\\install.esd``.  bootmgr does read UDF, which is why Setup boots.

This script reads the UDF tree of the source image and writes a new ISO9660
level 1 + Joliet image that carries the same files, the same volume label and
the same El Torito BIOS/UEFI boot entries.  File *data* is streamed from the
source image through pycdlib's extent reader and written once, so no 3 GiB
temporary extraction is needed and nothing is loaded into memory whole.

Requires pycdlib (tested 1.22.0).  Example:

    /tmp/opencode/isoenv/bin/python build-readable-iso.py \
        /home/agent/assets/tiny10-x64-23h2.iso \
        /home/agent/assets/tiny10-readable.iso

The output is deliberately outside the repository: Windows media is
copyrighted and must never be committed.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import re
import sys
import time

import pycdlib

MAX_FILE = 0xFFFFF800  # single ISO9660 directory record, as pycdlib uses
D_CHARS = re.compile(r"[^A-Z0-9_]")


def sanitize(name: str, limit: int) -> str:
    return D_CHARS.sub("_", name.upper())[:limit] or "_"


def iso_file_name(name: str, used: set[str]) -> str:
    """Deterministic unique level-2 name (31 characters, plus ;1)."""
    if "." in name and not name.startswith("."):
        base, ext = name.rsplit(".", 1)
    else:
        base, ext = name, ""
    base = sanitize(base, 24)
    ext = sanitize(ext, 3) if ext else ""
    candidate = f"{base}.{ext}" if ext else base
    counter = 1
    while candidate in used:
        suffix = f"_{counter}"
        candidate = f"{base[: 24 - len(suffix)]}{suffix}" + (f".{ext}" if ext else "")
        counter += 1
    used.add(candidate)
    return candidate


def iso_dir_name(name: str, used: set[str]) -> str:
    candidate = sanitize(name, 31)
    counter = 1
    while candidate in used:
        suffix = f"_{counter}"
        candidate = f"{candidate[: 31 - len(suffix)]}{suffix}"
        counter += 1
    used.add(candidate)
    return candidate


def joliet_name(name: str, used: set[str]) -> str:
    """Joliet allows 64 UCS-2 characters; shorten longer UDF names stably.

    Eight SxS/migration file names on the staged media are 65-85 characters.
    Truncating with a hash suffix keeps them unique and identifiable without
    touching the install payload; the deviation is recorded in the README.
    """
    candidate = name
    if len(candidate) > 64:
        digest = hashlib.sha1(name.encode("utf-8")).hexdigest()[:8]
        if "." in name and not name.startswith("."):
            base, ext = name.rsplit(".", 1)
        else:
            base, ext = name, ""
        keep = 64 - len(digest) - 1 - (len(ext) + 1 if ext else 0)
        candidate = f"{base[:keep]}~{digest}" + (f".{ext}" if ext else "")
    counter = 1
    while candidate.upper() in used:
        tag = f"_{counter}"
        if "." in candidate and not candidate.startswith("."):
            base, ext = candidate.rsplit(".", 1)
            candidate = f"{base[: 63 - len(tag) - len(ext)]}{tag}.{ext}"
        else:
            candidate = f"{candidate[: 63 - len(tag)]}{tag}"
        counter += 1
    used.add(candidate.upper())
    return candidate


def udf_entries(iso: pycdlib.PyCdlib):
    dirs: list[str] = []
    files: list[tuple[str, int]] = []
    for root, subdirs, filenames in iso.walk(udf_path="/"):
        for name in sorted(subdirs):
            dirs.append((root.rstrip("/") + "/" + name).lstrip("/"))
        for name in sorted(filenames):
            path = root.rstrip("/") + "/" + name
            length = iso.get_record(udf_path=path).get_data_length()
            files.append((path.lstrip("/"), length))
    return dirs, files


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", help="UDF-only source ISO")
    parser.add_argument("output", help="destination ISO (outside the repository)")
    parser.add_argument("--label", help="volume label (default: source PVD label)")
    parser.add_argument(
        "--unattend",
        help="answer file to place at /unattend.xml (never /autounattend.xml, so Setup "
        "does not consume it implicitly before WinPE is inspected)",
    )
    parser.add_argument(
        "--drop",
        action="append",
        default=[],
        metavar="UDF_PATH",
        help="omit a source path (e.g. /autounattend.xml, whose empty ProductKey fails validation)",
    )
    args = parser.parse_args()

    started = time.monotonic()
    source = pycdlib.PyCdlib()
    source.open(args.source)
    label = (args.label or source.pvd.volume_identifier.decode("utf-8", "replace")).strip()
    print(f"source label {label!r}", flush=True)

    dirs, files = udf_entries(source)
    dropped = {path.lstrip("/") for path in args.drop}
    files = [entry for entry in files if entry[0] not in dropped]
    dirs = [path for path in dirs if path not in dropped]
    total = sum(length for _, length in files)
    print(f"UDF tree: {len(dirs)} dirs, {len(files)} files, {total} bytes", flush=True)
    too_big = [(p, n) for p, n in files if n > MAX_FILE]
    if too_big:
        print(f"refusing: files exceed a single ISO9660 extent: {too_big}", file=sys.stderr)
        return 2

    # Map UDF paths onto ISO9660 (8.3) and Joliet names.  The boot-critical
    # names (BOOTMGR, BOOT\BCD, SOURCES\BOOT.WIM, EFI\...\EFISYS.BIN) fall out
    # of 8.3 naturally, so bootmgr can still find them through ISO9660.
    iso_dirs: dict[str, str] = {"": ""}
    joliet_dirs: dict[str, str] = {"": ""}
    used_by_parent: dict[str, set[str]] = {"": set()}
    joliet_used_by_parent: dict[str, set[str]] = {"": set()}
    for path in dirs:
        parent, _, name = path.rpartition("/")
        iso_dir = iso_dirs[parent] + "/" + iso_dir_name(name, used_by_parent.setdefault(parent, set()))
        iso_dirs[path] = iso_dir
        joliet_dirs[path] = joliet_dirs[parent] + "/" + joliet_name(name, joliet_used_by_parent.setdefault(parent, set()))
        used_by_parent.setdefault(path, set())
        joliet_used_by_parent.setdefault(path, set())

    iso_files: dict[str, str] = {}
    joliet_files: dict[str, str] = {}
    for path, _length in files:
        parent, _, name = path.rpartition("/")
        iso_files[path] = iso_dirs[parent] + "/" + iso_file_name(name, used_by_parent[parent]) + ";1"
        joliet_files[path] = joliet_dirs[parent] + "/" + joliet_name(name, joliet_used_by_parent[parent])

    out = pycdlib.PyCdlib()
    out.new(interchange_level=2, vol_ident=label, joliet=3)

    for path in dirs:
        out.add_directory(iso_path=iso_dirs[path], joliet_path=joliet_dirs[path])

    stack = contextlib.ExitStack()
    try:
        done = 0
        last_report = 0.0
        for path, length in files:
            fp = stack.enter_context(source.open_file_from_iso(udf_path="/" + path))
            out.add_fp(fp, length, iso_path=iso_files[path], joliet_path=joliet_files[path])
            done += length
            now = time.monotonic()
            if now - last_report > 10:
                last_report = now
                print(f"  staged {done}/{total} bytes ({100 * done / total:.1f}%)", flush=True)

        if args.unattend:
            with open(args.unattend, "rb") as answer:
                data = answer.read()
            out.add_fp(
                io.BytesIO(data),
                len(data),
                iso_path="/UNATTEND.XML;1",
                joliet_path="/unattend.xml",
            )
            print(f"added answer file {args.unattend} ({len(data)} bytes)", flush=True)
        # Preserve the original El Torito layout: BIOS initial entry first
        # (etfsboot.com, 8 sectors), then the UEFI platform-0xEF section
        # (efisys.bin, 2880 sectors).  Both files are already on the ISO.
        out.add_eltorito(iso_files["boot/etfsboot.com"], platform_id=0)
        out.add_eltorito(iso_files["efi/microsoft/boot/efisys.bin"], efi=True)

        print(f"writing {args.output}", flush=True)
        out.write(args.output)
    finally:
        stack.close()
        out.close()
        source.close()

    print(f"done in {time.monotonic() - started:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
