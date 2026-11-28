# 32-bit Windows gate — Hangover/WoW64 on Debian 13 aarch64

This gate answers the one question the FEX/Hangover result left open
(`experiments/fex/README.md`, ADR-0005): can Hangover run a **real 32-bit x86
Windows PE**, and what does it cost? Hangover 11.16 ships two i386 emulation
DLLs — `libwow64fex.dll` (FEX) and `wowbox64.dll` (Box64) — selected by
Hangover's documented `HODLL` environment variable. The gate records the
`HKLM\Software\Microsoft\Wow64\x86` value as a control (the prefix points it
at `xtajit.dll`, which Hangover does not ship), but `HODLL` is what each
measured phase sets.

**Result: a real i386 PE prints `X86-32` 5/5 under Hangover 11.16 through
`wowbox64.dll` (Box64).** `HODLL=libwow64fex.dll` does select FEX — the DLL
loads and prints `starting FEX (Hangover 11.16)` — but the process then crashes
with `c0000005` before running the fixture. Details below; no claim is made
beyond a 3 KiB console fixture and process startup.

## Measured (2026-11-28, 8 GiB disk, Debian 13 aarch64)

| Measurement | Value |
| --- | ---: |
| Hangover version | `wine-11.16 (Hangover)` |
| Install four .debs | 322.7 s, exit 0 |
| `wineboot -u` / prefix | 94.4 s, exit 0, 2.5 GiB prefix |
| Disk after install | 2.7 GiB of 8 GiB |
| Native aarch64 `ARM-42` ×5 | 36–41 ms, **median 38 ms** |
| x86-64 `X64-42` via `libarm64ecfex.dll` ×5 | 61–80 ms, **median 62 ms** |
| i386 `X86-32`, unmodified prefix ×1 | 812 ms warm, output correct |
| i386 `X86-32` via `HODLL=wowbox64.dll` ×5 (latest) | 659–754 ms, **median 683 ms** |
| i386 `X86-32` via `wowbox64.dll` ×5 (earlier run) | 625–658 ms, **median 634 ms** |
| i386 `X86-32` ratio vs native (latest) | **18.5×** |
| Reboot, same disk (`ARM-42` / `X64-42` / `X86-32`, latest) | 3210 / 135 / 808 ms |
| 32-bit FEX via `HODLL=libwow64fex.dll` | loads, starts FEX, then `c0000005`, exit 5 |

Loaders, from `WINEDEBUG=+loaddll`:

- x86-64: `libarm64ecfex.dll`, banner `starting FEX (Hangover 11.16) based
  libarm64ecfex.dll`.
- i386, unmodified default and `HODLL=wowbox64.dll`: `wowbox64.dll`, banner
  `WowBox64 arm64 v0.4.4 (Hangover 11.16) with Dynarec`, then `X86-32`.
- i386, `HODLL=libwow64fex.dll`: `libwow64fex.dll`, banner `starting FEX
  (Hangover 11.16) based libwow64fex.dll`, then the crash below.
- The prefix's default `Wow64\x86` value is `xtajit.dll`, which Hangover does
  not ship; without `HODLL`, Wine falls back to `wowbox64.dll`.

### Exact 32-bit FEX blocker

With the documented switch:

```
HODLL=libwow64fex.dll WINEDEBUG=+loaddll wine x86-32.exe
0024:trace:loaddll:build_module Loaded L"C:\\windows\\system32\\libwow64fex.dll" ...
starting FEX (Hangover 11.16) based libwow64fex.dll
0024:err:seh:NtRaiseException Unhandled exception code c0000005 flags 0 addr 0x7bdee673
```

Exit 5, no fixture output. So the earlier registry-only explanation was wrong:
HODLL is honored and does load FEX; the crash is inside the 32-bit FEX runtime
of this Hangover build, not a loader that ignores the selection. The optional
`pnpm probe:wine32-fex-swap` (which forces `libwow64fex.dll` over
`wowbox64.dll` and restores it, SHA-256 verified) reproduces the same crash and
remains as a diagnostic.

A newer FEX does not fix it on its own: the CI `wine_dll_artifacts` build from
FEX commit `d663eb8` (2026-11-27; `libwow64fex.dll` SHA-256 `a6776979…fe2f7`,
Unix helper `6ac84387…e06e9`) was copied over the Hangover 11.16 pair and
selected with `HODLL=libwow64fex.dll`. It crashes at the same address
(`c0000005`, `0x7bdee673`), while the same build's `libarm64ecfex` still runs
`X64-42`. The originals were restored and hash-verified. So the 32-bit failure
is not merely a stale FEX DLL; it needs matched Wine/WoW64 integration (as the
Steam Frame research recommends), not a swap.

Evidence: `results/2026-11-28T18-28-03Z-wine32.json` (HODLL gate, latest) and
`results/2026-11-28T15-23-43Z-wine32.json` (earlier 634 ms run), plus
`results/2026-11-28T15-25-33Z-fex-swap.json` (forced-swap crash + restore).
The 2.7 GiB disk and the 293 MB tarball are gitignored/not committed.

### What this means

- **32-bit Windows programs are no longer an unmeasured gap.** A real i386 PE
  runs under Hangover at ~0.68 s per process (median 683 ms; 634 ms in the
  earlier run), 18.5× native startup and ~62× faster than the earlier
  whole-Wine-under-Box64 x86-64 path (42.3 s).
- **Hangover's 32-bit FEX path remains unusable.** `HODLL` selects FEX
  correctly, but this build crashes in the 32-bit FEX runtime (`c0000005`).
  The only usable i386 emulator in 11.16 is Box64; a newer Hangover/FEX build
  is required to retest.
- A real 32-bit GUI application is now covered by `experiments/wine-gui/`:
  official PuTTY opens `"PuTTY Configuration"` under `wowbox64.dll`.
- A 32-bit Direct3D 9 frame now passes on the same disk
  (`experiments/wine32-d3d9/`, 3/3, `fnv1a32=7a1f26c5`).
- Do not describe Hangover 11.16 as 32-bit-FEX capable.

## Fixture

`assets/echo32.c` is a 3 KiB i386 PE that imports only `KERNEL32.dll` and
prints `X86-32`. Build it with Zig 0.16:

```sh
cd experiments/wine32/assets
ZIG="$(mise which zig)" ./build.sh
# PE machine 0x4c01 (i386)
```

`build.sh` refuses to produce an output whose COFF Machine is not `0x014c`; the
harness re-checks the header of every fixture (aarch64 `0xaa64`, x86-64
`0x8664`, i386 `0x014c`) before installing it in the guest.

## How to run it

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:wine32 --fresh --disk 8        # ~10 min: install, prefix, runs
```

Options: `--fresh`, `--reuse` (skip install/prefix if the packages and prefix
are already on the disk), `--disk GiB` (default 8), `--mem 4096`, `--runs 5`,
`--no-reboot`, `--json FILE`. The 8 GiB sparse data disk lives in `.cache/`
and is gitignored. The pinned tarball is downloaded once inside the guest and
verified against its SHA-256; nothing large is committed.

The optional forced-FEX probe needs the disk prepared by the gate:

```bash
pnpm probe:wine32-fex-swap      # ~30 s; restores wowbox64.dll afterwards
```

## What the harness does

1. Boots `debian.erofs` with the 8 GiB data disk, host networking, no display.
2. Installs the pinned Hangover 11.16 tarball
   (`b5493f59…e861a`, 293,099,520 bytes), records package versions and the
   hashes of `libarm64ecfex.dll`, `libwow64fex.dll`, `wowbox64.dll`.
3. `wineboot -u` with `WINEPREFIX=/home/user/.wine-hangover`.
4. Runs the native `ARM-42` and x86-64 `X64-42` controls ×5 (regression check
   against the FEX gate), with `+loaddll` evidence for `libarm64ecfex.dll`.
5. Probes `x86-32.exe` with the **unmodified** prefix (Box64 fallback), then
   runs with `HODLL=libwow64fex.dll` ×5 and `HODLL=wowbox64.dll` ×5. The
   `Wow64\x86` registry value is written as a control and recorded. Each
   first run uses `WINEDEBUG=+loaddll`.
6. If both 32-bit paths fail, records exit codes, the exact Wine/loader error,
   `df`, prefix size, registry value and the installed DLL list.
7. Reboots and re-runs `ARM-42`, `X64-42` and `X86-32` on the same disk.

A run that cannot print `X86-32` is reported as `blocked`, not passed.

## Limits

- Startup of a 3 KiB console PE built with Zig; no GUI, D3D, audio, input,
  installer, anti-cheat or real application.
- Only the two Hangover i386 emulators; no standalone FEX/Box86 rootfs, no
  `wine32`/`libwine:i386` old-WoW64 path.
- The default `xtajit.dll` value is expected from the package layout. `HODLL`
  and the registry value are explicit configuration, not a compatibility claim
  about a stock prefix; the FEX path is selected and still crashes.
