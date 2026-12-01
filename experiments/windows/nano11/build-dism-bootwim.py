#!/usr/bin/env python3
"""Instrument a WinPE boot.wim with a startup script.

Copies the proven Windows 10 19044 WinPE (tiny10's boot.wim, boot image 2) and
replaces its ``winpeshl.ini`` and ``wminstall.cmd``. The default entry script
writes the UEFI boot files for a disk whose Windows filesystem was applied on
the host and preloaded into the target IdbDisk (see preload-disk.mjs): it finds
the preloaded ESP and Windows volume by content (diskpart cannot re-letter an
MBR 0xEF ESP) and runs ``bcdboot <Windows> /s <ESP> /f UEFI``. ``--cmd`` swaps
in a different entry script for diagnostics.

``wimlib-imagex update`` only rewrites the changed resources, so the edit keeps
the image's Boot Index (a capture without ``--boot`` is rejected by bootmgr with
0xc0000487; see probe-winpe-diskpart.py). The rebuilt WIM is verified by
reading the three files back out and comparing SHA-256.

Usage (wimlib-imagex 1.14.5; LD_LIBRARY_PATH to its private libwim):

    export LD_LIBRARY_PATH=/tmp/opencode/wimtools/root/usr/lib/x86_64-linux-gnu
    python3 experiments/windows/nano11/build-dism-bootwim.py \
        /home/agent/.cache/wm-nano11/tiny10-boot.wim 2 \
        /home/agent/.cache/wm-nano11/dism/boot-dism.wim

Then build the FAT media with that WIM as sources/boot.wim (the preload path
needs no install.esd, so the media shrinks from 2.4 GB to 731 MB):

    /tmp/opencode/nano11-fat-venv/bin/python experiments/windows/media/build-fat-media.py \
        /home/agent/assets/nano11-25h2.iso OUT.img \
        --replace CACHE/boot-dism.wim:sources/boot.wim --cluster-kib 8
"""

import argparse
import hashlib
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.abspath(__file__))
WINPE_DIR = os.path.join(ROOT, "winpe")
FILES = ["winpeshl.ini", "wminstall.cmd"]
DEST = "/Windows/System32"


def run(argv, **kwargs):
    return subprocess.run(argv, check=True, **kwargs)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("wim", help="source boot.wim (e.g. tiny10-boot.wim)")
    parser.add_argument("index", type=int, help="boot image index (tiny10: 2)")
    parser.add_argument("output", help="instrumented boot.wim to write")
    parser.add_argument("--wimlib", default=os.environ.get("WIMLIB", "wimlib-imagex"))
    parser.add_argument(
        "--add",
        action="append",
        default=[],
        metavar="LOCAL:GUEST",
        help="add an extra binary file at GUEST path inside the WIM (repeatable)",
    )
    parser.add_argument(
        "--cmd",
        default=os.path.join(WINPE_DIR, "wminstall.cmd"),
        help="WinPE entry script injected as wminstall.cmd (default winpe/wminstall.cmd)",
    )
    args = parser.parse_args()
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)

    work = tempfile.mkdtemp(prefix="wm-dism-wim-")
    try:
        commands = []
        staged = {}
        for name in FILES:
            if name == "wminstall.cmd":
                source = os.path.abspath(args.cmd)
            else:
                source = os.path.join(WINPE_DIR, name)
            # Guest-side files must be CRLF: cmd.exe's label scan is unreliable
            # with bare LF, and winpeshl.ini expects CRLF too.
            with open(source, "r", encoding="utf-8") as handle:
                text = handle.read().replace("\r\n", "\n")
            target = os.path.join(work, name)
            with open(target, "w", encoding="utf-8", newline="\r\n") as handle:
                handle.write(text)
            staged[name] = target
            commands.append(f"add {target} {DEST}/{name}")

        extra_paths = []
        for spec in args.add:
            local, _, guest = spec.partition(":")
            if not local or not guest:
                raise SystemExit(f"--add needs LOCAL:GUEST, got {spec}")
            if not os.path.isfile(local):
                raise SystemExit(f"--add: {local} does not exist")
            target = os.path.join(work, os.path.basename(guest))
            import shutil as _shutil

            _shutil.copyfile(local, target)
            commands.append(f"add {target} {guest}")
            extra_paths.append((target, guest))

        command_file = os.path.join(work, "update.txt")
        with open(command_file, "w", encoding="utf-8") as handle:
            handle.write("\n".join(commands) + "\n")

        print(f"source: {args.wim} image {args.index}")
        # wimlib-imagex update rewrites the WIM in place; work on a copy so the
        # cached source stays untouched.
        import shutil

        if os.path.abspath(args.wim) != os.path.abspath(args.output):
            shutil.copyfile(args.wim, args.output)
        with open(command_file, "rb") as stdin:
            run([args.wimlib, "update", args.output, str(args.index)], stdin=stdin)

        info = run([args.wimlib, "info", args.output], capture_output=True, text=True).stdout
        boot = [line.strip() for line in info.splitlines() if "Boot Index" in line]
        if not boot or boot[0].split(":")[-1].strip() != str(args.index):
            raise SystemExit(f"unexpected boot index after update: {boot}")

        for name in FILES:
            data = run(
                [args.wimlib, "extract", args.output, str(args.index), f"{DEST}/{name}", "--to-stdout"],
                capture_output=True,
            ).stdout
            expected = sha256(staged[name])
            actual = hashlib.sha256(data).hexdigest()
            if data != open(staged[name], "rb").read():
                raise SystemExit(f"verify: {name} read back differs from the staged file")
            print(f"  ok {DEST}/{name} ({len(data)} bytes, sha256 {actual[:16]}...)")

        for target, guest in extra_paths:
            data = run(
                [args.wimlib, "extract", args.output, str(args.index), guest, "--to-stdout"],
                capture_output=True,
            ).stdout
            if data != open(target, "rb").read():
                raise SystemExit(f"verify: {guest} read back differs from the staged file")
            print(f"  ok {guest} ({len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()[:16]}...)")

        print(f"wrote {args.output}: {os.path.getsize(args.output)} bytes, Boot Index {args.index}")
    finally:
        import shutil

        shutil.rmtree(work, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
