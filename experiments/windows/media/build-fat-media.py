#!/usr/bin/env python3
"""Build a bootable FAT32 disk image from the nano11 (Windows 11 25H2) tree.

The nano11 ISO is UDF-only: WinPE's setup reads it through UDF, but OVMF's
El Torito/ATAPI path times out starting it, and the full 2.3 GB image does not
fit the synchronous UEFI CD load. A fixed disk with an EFI System Partition
(FAT32, MBR type 0xEF) avoids both: the firmware's FAT driver reads it and
Windows' in-box FAT driver reads the same bytes once WinPE is running.

Layout written here:

    LBA 0            MBR, one partition, type 0xEF
    LBA 2048         FAT32 BPB + FSInfo, 2 FATs, 4 KiB clusters
    partition        \\EFI\\BOOT\\BOOTX64.EFI, \\EFI\\Microsoft\\Boot\\*,
                     \\boot\\*, \\bootmgr, \\bootmgr.efi, \\setup.exe,
                     \\sources\\* (boot.wim and, unless excluded, install.esd)

The tree comes from the ISO's UDF namespace (pycdlib). Files are streamed
straight into the image, so the host needs room for the image only, not a
second extracted copy. ``--exclude`` leaves a named file out (the probe image
omits ``sources/install.esd``); ``--put LOCAL:DEST`` adds a local file such as
an Autounattend.xml at the root.

Usage:
    pip install pycdlib
    python3 build-fat-media.py /home/agent/assets/nano11-25h2.iso \
        /tmp/opencode/nano11-fat/nano11-fat.img \
        --put experiments/windows/nano11/Autounattend.xml:Autounattend.xml
    python3 build-fat-media.py ... --exclude sources/install.esd \
        --output /tmp/opencode/nano11-fat/nano11-boot-probe.img

The script verifies the image by reopening it with pyfatfs (an independent
FAT implementation) and comparing every extracted file's SHA-256.
"""

import argparse
import hashlib
import os
import struct
import sys
import time

try:
    import pycdlib
except ImportError:
    sys.exit("pycdlib is required: pip install pycdlib")

SECTOR = 512
PARTITION_LBA = 2048
RESERVED_SECTORS = 32
NUM_FATS = 2
EOC = 0x0FFFFFFF

# Windows Setup media paths. /sources is walked recursively and can be filtered.
ISO_FILES = ["/bootmgr", "/bootmgr.efi", "/setup.exe"]
ISO_TREES = ["/boot", "/efi", "/sources"]

INVALID_SHORT = set('"*+,/:;<=>?[\\]|')


def udf_name(entry):
    return entry.file_identifier().decode("utf-16-be", "ignore").replace("\x00", "")


def collect_tree(iso, excludes):
    """Return (files, dirs) with ISO/UDF sources, sizes and paths without '/'."""
    files = []  # (guest_path, source, kind, size)
    dirs = set()

    def add_file(path, size, source):
        guest = path.lstrip("/")
        if guest in excludes:
            return
        parent = os.path.dirname(guest)
        while parent:
            dirs.add(parent)
            parent = os.path.dirname(parent)
        files.append((guest, source, "iso", size))

    def walk(path):
        for entry in iso.list_children(udf_path=path):
            if entry is None:
                continue
            name = udf_name(entry)
            child = path.rstrip("/") + "/" + name
            if entry.is_dir():
                walk(child)
            else:
                add_file(child, entry.get_data_length(), child)

    for tree in ISO_TREES:
        walk(tree)
    for path in ISO_FILES:
        entry = [e for e in iso.list_children(udf_path="/") if e and "/" + udf_name(e) == path][0]
        add_file(path, entry.get_data_length(), path)
    return files, dirs


def put_stub(spec, excludes):
    guest, _, size = spec.partition(":")
    guest = guest.lstrip("/").replace("\\", "/")
    if guest in excludes:
        return None
    return (guest, None, "stub", int(size))


def put_local(spec, excludes):
    source, _, guest = spec.partition(":")
    if not guest:
        raise SystemExit(f"--put wants LOCAL:DEST, got {spec!r}")
    guest = guest.lstrip("/").replace("\\", "/")
    if guest in excludes:
        return None
    if not os.path.isfile(source):
        raise SystemExit(f"--put source does not exist: {source}")
    return (guest, os.path.abspath(source), "local", os.path.getsize(source))


def split_83(name):
    """Return (base, ext) if the name already fits an 8.3 short name, else None."""
    if name in (".", ".."):
        return None
    upper = name.upper()
    if upper != name and name.lower() != name:
        return None  # mixed case needs an LFN entry to preserve it
    base, dot, ext = upper.rpartition(".")
    if not dot:
        base, ext = upper, ""
    if not base or len(base) > 8 or len(ext) > 3:
        return None
    if any(ch in INVALID_SHORT or ch in " ." for ch in base + ext):
        return None
    return base, ext


def short_alias(name, used):
    base, dot, ext = name.upper().rpartition(".")
    if not dot:
        base, ext = name.upper(), ""
    clean = lambda text: "".join("_" if (c in INVALID_SHORT or c in " .") else c for c in text)
    base, ext = clean(base), clean(ext)[:3]
    for number in range(1, 100000):
        suffix = f"~{number}"
        stem = (base[: max(1, 8 - len(suffix))] or "FILE")
        short = (stem + suffix).ljust(8) + ext.ljust(3)
        encoded = short.encode("ascii", "replace")
        if len(encoded) == 11 and encoded not in used:
            return encoded
    raise SystemExit(f"cannot make a short name for {name}")


def encode_short(base, ext):
    return (base.ljust(8)[:8] + ext.ljust(3)[:3]).encode("ascii")


def short_checksum(short):
    total = 0
    for byte in short:
        total = (((total & 1) << 7) + (total >> 1) + byte) & 0xFF
    return total


def lfn_entries(name, short):
    units = name.encode("utf-16-le")
    units = [units[i : i + 2] for i in range(0, len(units), 2)]
    checksum = short_checksum(short)
    chunks = [units[i : i + 13] for i in range(0, len(units), 13)]
    entries = []
    for ordinal in range(len(chunks), 0, -1):
        chunk = list(chunks[ordinal - 1])
        while len(chunk) < 13:
            chunk.append(b"\x00\x00" if len(chunk) == len(chunks[ordinal - 1]) else b"\xff\xff")
        raw = bytearray(32)
        raw[0] = ordinal | (0x40 if ordinal == len(chunks) else 0)
        raw[11] = 0x0F
        raw[13] = checksum
        positions = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30]
        for index, position in enumerate(positions):
            raw[position : position + 2] = chunk[index]
        entries.append(bytes(raw))
    return entries


def needs_lfn(name):
    """True when the name cannot round-trip through an uppercase 8.3 entry."""
    if name in (".", ".."):
        return False
    return split_83(name) is None or name != name.upper()


def directory_entries(name, short, attr, cluster, size, lfn):
    """Short entry plus LFN entries (LFN first, in FAT's reverse order)."""
    if len(short) != 11:
        raise SystemExit(f"short name for {name!r} is {len(short)} bytes, expected 11")
    raw = bytearray(32)
    raw[0:11] = short
    raw[11] = attr
    raw[12] = 0
    # Fixed timestamp: 2026-01-01 00:00:00.
    date = ((2026 - 1980) << 9) | (1 << 5) | 1
    struct.pack_into("<H", raw, 14, 0)  # creation time
    struct.pack_into("<H", raw, 16, date)  # creation date
    struct.pack_into("<H", raw, 18, date)  # last access date
    struct.pack_into("<H", raw, 20, (cluster >> 16) & 0xFFFF)
    struct.pack_into("<H", raw, 22, 0)  # write time
    struct.pack_into("<H", raw, 24, date)  # write date
    struct.pack_into("<H", raw, 26, cluster & 0xFFFF)
    struct.pack_into("<I", raw, 28, size)
    entries = lfn_entries(name, short) if lfn else []
    entries.append(bytes(raw))
    return entries


def plan_image(files, dirs, label, slack_bytes=0, cluster_kib=4):
    cluster_sectors = cluster_kib * 1024 // SECTOR
    cluster_bytes = cluster_sectors * SECTOR

    # Directory entry bytes, including "." and ".." for every non-root dir.
    names = {}
    per_dir = {"": [(label, 0x08, 0, 0, False)]}  # volume label
    for directory in sorted(dirs):
        per_dir.setdefault(directory, [])
    for guest, _, _, size in files:
        parent = os.path.dirname(guest)
        name = os.path.basename(guest)
        per_dir.setdefault(parent, []).append((name, 0x20, 0, size, False))
    for directory in sorted(dirs):
        parent = os.path.dirname(directory)
        base = os.path.basename(directory)
        per_dir[directory].insert(0, (".", 0x10, 0, 0, True))
        per_dir[directory].insert(1, ("..", 0x10, 0, 0, True))
        per_dir.setdefault(parent, []).append((base, 0x10, 0, 0, False))

    used_names = {}
    entries_bytes = 0
    dir_clusters = {}
    total_dir_clusters = 0
    for directory, items in per_dir.items():
        used = used_names.setdefault(directory, set())
        count = 0
        for name, attr, _, _, fixed in items:
            if fixed or name in (".", ".."):
                count += 32
                continue
            short83 = split_83(name)
            short = encode_short(*short83) if short83 is not None else short_alias(name, used)
            if needs_lfn(name):
                count += 32 * (len(lfn_entries(name, short)) + 1)
            else:
                count += 32
            used.add(short)
        clusters = max(1, -(-count // cluster_bytes))
        dir_clusters[directory] = clusters
        total_dir_clusters += clusters
        entries_bytes += count

    file_clusters = sum(max(1, -(-size // cluster_bytes)) for _, _, _, size in files)
    data_clusters = total_dir_clusters + file_clusters
    # Leave real free clusters: Windows boot manager writes bootstat.dat to the
    # ESP, and a completely full FAT is not a medium Setup expects.
    total_clusters = data_clusters + max(0, -(-slack_bytes // cluster_bytes))
    fat_sectors = -(-((total_clusters + 2) * 4) // SECTOR)
    data_sectors = total_clusters * cluster_sectors
    partition_sectors = RESERVED_SECTORS + NUM_FATS * fat_sectors + data_sectors
    total_sectors = PARTITION_LBA + partition_sectors
    return {
        "cluster_sectors": cluster_sectors,
        "cluster_bytes": cluster_bytes,
        "dir_clusters": dir_clusters,
        "total_clusters": total_clusters,
        "data_clusters": data_clusters,
        "fat_sectors": fat_sectors,
        "partition_sectors": partition_sectors,
        "total_sectors": total_sectors,
        "per_dir": per_dir,
        "entries_bytes": entries_bytes,
    }


def write_bpb(image, partition_sectors, fat_sectors, total_clusters, cluster_sectors):
    base = PARTITION_LBA * SECTOR
    bpb = bytearray(SECTOR)
    bpb[0:3] = b"\xeb\x58\x90"
    bpb[3:11] = b"MSWIN4.1"
    struct.pack_into("<H", bpb, 11, SECTOR)
    bpb[13] = cluster_sectors
    struct.pack_into("<H", bpb, 14, RESERVED_SECTORS)
    bpb[16] = NUM_FATS
    struct.pack_into("<H", bpb, 17, 0)  # root entries (FAT32)
    struct.pack_into("<H", bpb, 19, 0)  # total sectors 16
    bpb[21] = 0xF8
    struct.pack_into("<H", bpb, 22, 0)  # FAT size 16
    struct.pack_into("<H", bpb, 24, 63)
    struct.pack_into("<H", bpb, 26, 255)
    struct.pack_into("<I", bpb, 28, PARTITION_LBA)
    struct.pack_into("<I", bpb, 32, partition_sectors)
    struct.pack_into("<I", bpb, 36, fat_sectors)
    struct.pack_into("<H", bpb, 40, 0)  # ext flags
    struct.pack_into("<H", bpb, 42, 0)  # fs version
    struct.pack_into("<I", bpb, 44, 2)  # root cluster
    struct.pack_into("<H", bpb, 48, 1)  # FSInfo sector
    struct.pack_into("<H", bpb, 50, 6)  # backup boot sector
    bpb[64] = 0x80
    bpb[66] = 0x29
    struct.pack_into("<I", bpb, 67, 0x4E414E4F)  # volume serial "NANO"
    bpb[71:82] = b"NANO11BOOT "
    bpb[82:90] = b"FAT32   "
    bpb[510:512] = b"\x55\xaa"
    image[base : base + SECTOR] = bpb
    image[base + 6 * SECTOR : base + 7 * SECTOR] = bpb

    fsinfo = bytearray(SECTOR)
    struct.pack_into("<I", fsinfo, 0, 0x41615252)
    struct.pack_into("<I", fsinfo, 484, 0x61417272)
    struct.pack_into("<I", fsinfo, 488, 0xFFFFFFFF)  # free clusters unknown
    struct.pack_into("<I", fsinfo, 492, 0xFFFFFFFF)
    struct.pack_into("<I", fsinfo, 508, 0xAA550000)
    image[base + SECTOR : base + 2 * SECTOR] = fsinfo
    image[base + 7 * SECTOR : base + 8 * SECTOR] = fsinfo

    # MBR: one ESP partition. Firmware reads the partition table, not the code.
    mbr = bytearray(SECTOR)
    mbr[0:3] = b"\xeb\x3c\x90"
    mbr[3:11] = b"NANO11  "
    entry = PARTITION_LBA * SECTOR
    mbr[446] = 0x00
    mbr[447] = 0xFE  # CHS start
    mbr[448] = 0xFF
    mbr[449] = 0xFF
    mbr[450] = 0xEF
    mbr[451] = 0xFE  # CHS end
    mbr[452] = 0xFF
    mbr[453] = 0xFF
    struct.pack_into("<I", mbr, 454, PARTITION_LBA)
    struct.pack_into("<I", mbr, 458, partition_sectors)
    mbr[510:512] = b"\x55\xaa"
    image[0:SECTOR] = mbr


class SliceWriter:
    """File object writing into a fixed offset of the image (pycdlib sink)."""

    def __init__(self, image, start, length):
        self.image = image
        self.start = start
        self.length = length
        self.position = 0

    def write(self, data):
        if self.position + len(data) > self.length:
            raise IOError("write past the file's extent")
        self.image[self.start + self.position : self.start + self.position + len(data)] = data
        self.position += len(data)
        return len(data)

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        if whence == 0:
            self.position = offset
        elif whence == 1:
            self.position += offset
        else:
            self.position = self.length + offset
        return self.position


def write_fat(image, layout, fat_base, fat_sectors, chains):
    fat = bytearray(fat_sectors * SECTOR)
    struct.pack_into("<I", fat, 0, 0x0FFFFFF8)
    struct.pack_into("<I", fat, 4, EOC)
    for cluster, link in chains:
        struct.pack_into("<I", fat, cluster * 4, link)
    image[fat_base : fat_base + len(fat)] = fat
    second = fat_base + fat_sectors * SECTOR
    image[second : second + len(fat)] = fat


def put_replace(spec):
    """LOCAL:GUEST — use LOCAL's bytes for the tree file GUEST (e.g. a trimmed boot.wim)."""
    source, _, guest = spec.partition(":")
    guest = guest.lstrip("/").replace("\\", "/")
    if not guest:
        raise SystemExit(f"--replace wants LOCAL:DEST, got {spec!r}")
    if not os.path.isfile(source):
        raise SystemExit(f"--replace source does not exist: {source}")
    return (guest, os.path.abspath(source), "local", os.path.getsize(source))


def build(iso_path, output, excludes, puts, label, slack_bytes=64 * 1024 * 1024, stubs=(), replaces=(), cluster_kib=4):
    started = time.time()
    iso = pycdlib.PyCdlib()
    iso.open(iso_path)
    files, dirs = collect_tree(iso, excludes)
    stubs = [put_stub(spec, set()) for spec in stubs]
    for spec in puts:
        put = put_local(spec, excludes)
        if put:
            guest, source, kind, size = put
            parent = os.path.dirname(guest)
            while parent:
                dirs.add(parent)
                parent = os.path.dirname(parent)
            files.append(put)
    replace_paths = set()
    for spec in replaces:
        replacement = put_replace(spec)
        guest = replacement[0]
        parent = os.path.dirname(guest)
        while parent:
            dirs.add(parent)
            parent = os.path.dirname(parent)
        replace_paths.add(guest)
    stub_paths = {stub[0] for stub in stubs if stub}
    files = [entry for entry in files if entry[0] not in stub_paths | replace_paths] + [stub for stub in stubs if stub]
    files += [put_replace(spec) for spec in replaces]
    print(f"tree: {len(files)} files, {len(dirs)} directories, {sum(f[3] for f in files)} bytes")

    layout = plan_image(files, dirs, label[:11], slack_bytes, cluster_kib)
    total = layout["total_sectors"] * SECTOR
    print(
        f"image: {total} bytes, {layout['total_clusters']} clusters of "
        f"{layout['cluster_bytes']} bytes, FAT {layout['fat_sectors']} sectors"
    )
    if total > 0xFFFFFFFF:
        raise SystemExit("image exceeds the MBR 2 TiB limit")

    image = bytearray(total)
    write_bpb(image, layout["partition_sectors"], layout["fat_sectors"], layout["total_clusters"], layout["cluster_sectors"])

    cluster_bytes = layout["cluster_bytes"]
    data_start = PARTITION_LBA * SECTOR + (RESERVED_SECTORS + NUM_FATS * layout["fat_sectors"]) * SECTOR
    next_cluster = 2
    chains = []
    clusters_by_path = {}
    for directory in layout["dir_clusters"]:
        clusters_by_path[directory] = next_cluster
        next_cluster += layout["dir_clusters"][directory]
    file_clusters = {}
    for guest, _, _, size in files:
        count = max(1, -(-size // cluster_bytes))
        file_clusters[guest] = (next_cluster, count)
        next_cluster += count
    if next_cluster - 2 != layout["data_clusters"]:
        raise SystemExit(f"cluster accounting mismatch: {next_cluster - 2} != {layout['data_clusters']}")

    # Directory contents.
    for directory, items in layout["per_dir"].items():
        first = clusters_by_path[directory]
        count = layout["dir_clusters"][directory]
        entries = bytearray()
        used = set()
        for name, attr, _, size, fixed in items:
            if fixed:
                raw = bytearray(32)
                raw[0:11] = (b".".ljust(11) if name == "." else b"..".ljust(11))
                raw[11] = attr
                struct.pack_into("<H", raw, 26, (first if name == "." else clusters_by_path.get(os.path.dirname(directory), 0)) & 0xFFFF)
                if name == "..":
                    parent = os.path.dirname(directory)
                    parent_cluster = clusters_by_path.get(parent, 0) if parent else 0
                    struct.pack_into("<H", raw, 26, parent_cluster & 0xFFFF)
                entries += raw
                continue
            if directory == "" and attr == 0x08:
                raw = bytearray(32)
                raw[0:11] = label.ljust(11)[:11].encode("ascii")
                raw[11] = 0x08
                entries += raw
                continue
            short83 = split_83(name)
            short = encode_short(*short83) if short83 is not None else short_alias(name, used)
            used.add(short)
            if attr == 0x10:
                cluster = clusters_by_path.get(os.path.join(directory, name) if directory else name, 0)
                entries += b"".join(directory_entries(name, short, attr, cluster, 0, needs_lfn(name)))
            else:
                cluster, _ = file_clusters[os.path.join(directory, name) if directory else name]
                entries += b"".join(directory_entries(name, short, attr, cluster, size, needs_lfn(name)))
        if len(entries) > count * cluster_bytes:
            raise SystemExit(f"directory {directory!r} needs {len(entries)} bytes, has {count * cluster_bytes}")
        start = data_start + (first - 2) * cluster_bytes
        image[start : start + len(entries)] = entries
        for index in range(count):
            cluster = first + index
            chains.append((cluster, EOC if index == count - 1 else cluster + 1))

    # File data. Files are contiguous; the FAT chain records it.
    for guest, source, kind, size in files:
        first, count = file_clusters[guest]
        start = data_start + (first - 2) * cluster_bytes
        if kind == "iso":
            iso.get_file_from_iso_fp(SliceWriter(image, start, size), udf_path="/" + guest)
        elif kind == "stub":
            # Zeroes; the image is already zero-filled. Diagnostic only.
            pass
        else:
            with open(source, "rb") as handle:
                written = 0
                while True:
                    chunk = handle.read(1024 * 1024)
                    if not chunk:
                        break
                    image[start + written : start + written + len(chunk)] = chunk
                    written += len(chunk)
                if written != size:
                    raise SystemExit(f"{source}: read {written}, expected {size}")
        for index in range(count):
            cluster = first + index
            chains.append((cluster, EOC if index == count - 1 else cluster + 1))
        if guest.endswith((".esd", ".wim")):
            print(f"  wrote {guest}: {size} bytes")
    iso.close()

    fat_base = PARTITION_LBA * SECTOR + RESERVED_SECTORS * SECTOR
    write_fat(image, layout, fat_base, layout["fat_sectors"], chains)

    with open(output, "wb") as handle:
        handle.write(image)
    print(f"wrote {output}: {len(image)} bytes in {time.time() - started:.1f}s")
    return files, dirs, layout


def verify(output, files):
    import shutil
    import tempfile

    from pyfatfs.PyFatFS import PyFatFS

    print("verify: reopening the partition with pyfatfs")
    started = time.time()
    # pyfatfs 1.x ignores its `offset` when it opens a filename, so hand it a
    # file that starts at the partition (a copy; the kernel page cache keeps
    # this cheap relative to the image write).
    with tempfile.NamedTemporaryFile(
        prefix="nano11-fat-", suffix=".part", delete=False, dir=os.path.dirname(os.path.abspath(output))
    ) as temporary:
        partition = temporary.name
        with open(output, "rb") as source:
            source.seek(PARTITION_LBA * SECTOR)
            shutil.copyfileobj(source, temporary, 8 * 1024 * 1024)
    fat = None
    try:
        fat = PyFatFS(partition, read_only=True, preserve_case=True)
        checked = 0
        for guest, _, _, size in files:
            with fat.openbin("/" + guest, "rb") as handle:
                digest = hashlib.sha256()
                total = 0
                while True:
                    chunk = handle.read(4 * 1024 * 1024)
                    if not chunk:
                        break
                    digest.update(chunk)
                    total += len(chunk)
            if total != size:
                raise SystemExit(f"verify: {guest}: {total} bytes, expected {size}")
            if guest.endswith((".wim", ".esd", ".efi", ".xml")) or "/" not in guest:
                print(f"  ok {guest} ({total} bytes, sha256 {digest.hexdigest()[:16]}…)")
            checked += 1
    finally:
        if fat is not None:
            fat.close()
        os.unlink(partition)
    print(f"verify: {checked} files read back in {time.time() - started:.1f}s")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", help="nano11 UDF ISO")
    parser.add_argument("output", help="FAT32 disk image to write")
    parser.add_argument("--exclude", action="append", default=[], help="guest path to omit (repeatable)")
    parser.add_argument("--put", action="append", default=[], help="LOCAL:DEST file to add (repeatable)")
    parser.add_argument("--label", default="NANO11BOOT", help="FAT volume label (11 chars)")
    parser.add_argument("--slack-mb", type=int, default=64, help="free space left on the FAT (MiB, default 64)")
    parser.add_argument("--stub", action="append", default=[], help="GUEST:SIZE replace a file with zeroes (diagnostic)")
    parser.add_argument("--replace", action="append", default=[], help="LOCAL:GUEST replace a tree file with LOCAL (e.g. a trimmed boot.wim)")
    parser.add_argument("--cluster-kib", type=int, default=4, help="FAT32 cluster size in KiB (1-32, default 4)")
    parser.add_argument("--no-verify", action="store_true", help="skip the pyfatfs read-back")
    args = parser.parse_args()
    excludes = {path.lstrip("/") for path in args.exclude}
    files, _, _ = build(
        args.source,
        args.output,
        excludes,
        args.put,
        args.label[:11],
        args.slack_mb * 1024 * 1024,
        args.stub,
        args.replace,
        args.cluster_kib,
    )
    if not args.no_verify:
        verify(args.output, files)


if __name__ == "__main__":
    main()
