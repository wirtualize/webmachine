# Real Windows GUI application — PuTTY on Hangover

This gate answers the next question after the console fixtures: does a **real
Windows GUI application** start under Hangover 11.16 on aarch64 Linux? It uses
the official PuTTY builds (MIT) in a headless Xvfb session:

- `w32/putty.exe` — i386 PE, run through Hangover WoW64 / Box64.
- `w64/putty.exe` — x86-64 PE, run through Hangover ARM64EC / FEX as a control.

The gate passes only when the 32-bit process is alive **and** X reports a
top-level `"PuTTY Configuration"` window. The 64-bit run is recorded, never
counted as a pass.

## Result (2026-11-28)

**32-bit PuTTY starts and creates its configuration window under
`wowbox64.dll`:**

```
0xa00008 "PuTTY Configuration": ("putty32.exe" "putty32.exe")  450x410+175+108
0xa00006 "PuTTY: hidden timing window": ("putty32.exe" "putty32.exe")  111x66+4+30
151 R<   putty32.exe     /home/user/putty32.exe
[BOX64] WowBox64 arm64 v0.4.4 (Hangover 11.16) with Dynarec ...
```

**64-bit PuTTY does not start under ARM64EC/FEX:** FEX begins
(`starting FEX (Hangover 11.16) based libarm64ecfex.dll`), then the process page
faults before any window:

```
wine: Unhandled page fault on read access to 0000000000457785
  at address 00000001400D48B2 (thread 0024), starting debugger...
```

That is a real application-compatibility result: the 3 KiB x86-64 fixture that
the FEX gate measures is not representative of arbitrary x86-64 GUI programs.
No x86-64 GUI compatibility is claimed.

| Measurement | Value |
| --- | ---: |
| Hangover / Wine | `wine-11.16 (Hangover)` |
| Boot of the reusable disk | 458 ms |
| Xvfb + X11 tools install (cached) | 4.2 s |
| Launch → `PuTTY Configuration` window | 9.9 s (first run, Box64) |
| Whole gate | 34.4 s |

Evidence: `results/2026-11-28T18-45-09Z-wine-gui.json` (window tree, process,
both download hashes, timings, 64-bit crash). The app builds are downloaded at
run time and checked against pinned SHA-256 values; they are not committed.

## Reproduce

The gate reuses the Hangover disk installed by the 32-bit gate, so run that
once first:

```bash
pnpm install
node scripts/fetch-distro.mjs debian
pnpm test:wine32 --fresh --disk 8   # ~10 min, installs Hangover + prefix
pnpm test:wine-gui                 # ~35 s with the disk and X11 packages warm
```

`pnpm test:wine-gui` boots `experiments/wine32/.cache/data.img`, installs
`xvfb xauth x11-utils libegl1 libgl1 libgles2` in the guest (network needed),
downloads both PuTTY builds, starts Xvfb `:99`, launches the app with
`HODLL=wowbox64.dll`, and polls `xwininfo -root -tree` for up to 30 s.

## Limits

- Window existence and a live process, not pixels, input, rendering quality or
  interaction. No screenshot is taken.
- One application and one version (`latest` at the time, hash-pinned); a
  different PuTTY build may behave differently.
- The 64-bit control is a single observed crash, not a compatibility matrix.
  It does show the ARM64EC/FEX path is not a general x86-64 GUI guarantee.
- Headless Xvfb has no compositor, GPU, audio or input devices.
