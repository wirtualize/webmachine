#!/usr/bin/env python3
"""Aggregate live-probe.mjs samples (p-*.json) into a per-function histogram.

    summarize-samples.py SYMDIR FROM_S TO_S FILE...

SYMDIR holds the *.syms tables pdb-symbols.py writes. Counts are samples taken
between scheduler slices, so they locate the work; they are not cycle counts.
"""
import json, os, sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
symbols = __import__("pdb-symbols")

directory, start, end, files = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), sys.argv[4:]
tables, functions, modules = {}, Counter(), Counter()
mips, runs, user, halted, samples = [0.0, 0.0], 0, 0, 0, 0
for path in files:
    try:
        probe = json.load(open(path))
    except ValueError:
        continue
    if not start <= probe["uptimeMs"] / 1000 <= end:
        continue
    runs += 1; user += probe["user"]; halted += probe["halted"]; samples += probe["samples"]
    for index, core in enumerate(probe["cores"][:2]):
        mips[index] += core["dRetired"] / probe["wallMs"] / 1000
    for place, count in probe["places"]:
        if place.startswith("user:"):
            modules["user"] += count; continue
        module, _, rva = place.partition("+")
        modules[module if rva else "unmapped"] += count
        name = module.replace(".pdb", ".syms")
        if name not in tables:
            file = os.path.join(directory, name)
            tables[name] = symbols.load(file) if os.path.exists(file) else None
        if rva and tables[name]:
            place = module[:-4] + "!" + symbols.nearest(tables[name], int(rva, 16)).rsplit("+", 1)[0]
        functions[place] += count
print(f"{runs} probes, mean MIPS {[round(m / max(1, runs), 1) for m in mips]}, user {user}/{samples}, halted {halted}/{samples}")
print("modules", modules.most_common(12))
for name, count in functions.most_common(28):
    print(f"{count:6d} {name}")
