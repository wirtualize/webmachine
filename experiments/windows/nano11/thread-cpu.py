#!/usr/bin/env python3
"""CPU ticks and context switches per thread between two kernel-state.js dumps.

    thread-cpu.py BEFORE.json AFTER.json [ROWS]

Uses KTHREAD.KernelTime/UserTime (15.6 ms ticks), i.e. Windows' own accounting.
live-probe.mjs samples are biased on one vCPU: v64 returns to the event loop at
timer deadlines, so most samples land in the clock interrupt.
"""
import json, sys

before, after = (json.load(open(path)) for path in sys.argv[1:3])
rows = int(sys.argv[3]) if len(sys.argv) > 3 else 25
index = lambda dump: {(p["pid"], t["tid"]): (p, t) for p in dump["processes"] for t in p["threads"]}
old, new = index(before), index(after)
ticks = after["tick"] - before["tick"]
out = []
for key, (process, thread) in new.items():
    prior = old.get(key, (None, {"kt": 0, "ut": 0, "switches": 0}))[1]
    out.append((thread["kt"] - prior["kt"], thread["ut"] - prior["ut"], thread["switches"] - prior["switches"], process["name"], key[1], thread.get("start"), thread["state"], thread.get("reason")))
print(f"{ticks} ticks ({ticks / 64:.0f} s guest time); accounted {sum(r[0] + r[1] for r in out)}")
print("kernel  user  switches  thread")
for row in sorted(out, key=lambda r: -(r[0] + r[1]))[:rows]:
    print(f"{row[0]:6d} {row[1]:5d} {row[2]:9d}  {row[3]} tid {row[4]} {row[5] or ''} {row[6]} {row[7] or ''}")
