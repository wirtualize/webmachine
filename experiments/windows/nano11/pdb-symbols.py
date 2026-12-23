#!/usr/bin/env python3
"""Fetch a public PDB from Microsoft's symbol server and write an RVA table.

    pdb-symbols.py NAME.pdb GUIDBYTES AGE OUTDIR

GUIDBYTES is the 16-byte CodeView GUID in memory order, as live-probe.mjs
prints it. Writes OUTDIR/NAME.syms ("rva name" sorted by rva). Needs
llvm-pdbutil. PDBs are Microsoft's and are not committed.
"""
import bisect, glob, os, re, subprocess, sys, urllib.request, uuid


def load(path):
    rvas, names = [], []
    for line in open(path):
        rva, name = line.rstrip("\n").split(" ", 1)
        rvas.append(int(rva, 16)); names.append(name)
    return rvas, names


def nearest(table, rva):
    at = bisect.bisect_right(table[0], rva) - 1
    return None if at < 0 else f"{table[1][at]}+0x{rva - table[0][at]:x}"


def main():
    name, guid, age, out = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
    os.makedirs(out, exist_ok=True)
    pdb = os.path.join(out, name)
    if not os.path.exists(pdb):
        key = uuid.UUID(bytes_le=bytes.fromhex(guid)).hex.upper() + f"{age:X}"
        url = f"https://msdl.microsoft.com/download/symbols/{name}/{key}/{name}"
        request = urllib.request.Request(url, headers={"User-Agent": "Microsoft-Symbol-Server/10.0.0.0"})
        with urllib.request.urlopen(request, timeout=60) as response, open(pdb, "wb") as file:
            file.write(response.read())
    tool = sorted(glob.glob("/usr/bin/llvm-pdbutil*"))[-1]
    dump = lambda flag: subprocess.run([tool, "dump", flag, pdb], capture_output=True, text=True, errors="replace").stdout
    bases = [int(x, 16) for x in re.findall(r"^\s*([0-9A-F]+) virtual address", dump("--section-headers"), re.M)]
    rows = []
    for symbol, segment, offset in re.findall(r"S_PUB32 \[size = \d+\] `(.*?)`\n\s+flags = .*?addr = (\d+):(\d+)", dump("--publics")):
        if 0 < int(segment) <= len(bases):
            rows.append((bases[int(segment) - 1] + int(offset), symbol))
    rows.sort()
    with open(os.path.join(out, name.replace(".pdb", ".syms")), "w") as file:
        file.writelines(f"{rva:x} {symbol}\n" for rva, symbol in rows)
    print(f"{name}: {len(rows)} public symbols")


if __name__ == "__main__":
    main()
