# 32-bit Windows gate — Hangover/WoW64 on Debian 13 aarch64

This gate answers the one question the FEX/Hangover result left open
(`experiments/fex/README.md`, ADR-0005): can Hangover run a **real 32-bit x86
Windows PE**, and what does it cost? Hangover 11.16 ships two i386 emulation
DLLs — `libwow64fex.dll` (FEX) and `wowbox64.dll` (Box64) — selected by Wine
through `HKLM\Software\Microsoft\Wow64\x86`. The unmodified prefix points that
key at `xtajit.dll` (the Windows ARM64 x86 emulator), which Hangover does not
ship; the gate records that default, then measures each bundled DLL.

**Result: a real i386 PE prints `X86-32` 5/5 under Hangover 11.16, but through
`wowbox64.dll` (Box64), not FEX.** The stock `wow64.dll` hardcodes the i386
emulator name, so writing `libwow64fex.dll` to the documented
`Wow64\x86` key is ignored. Forcing the shipped FEX DLL under the hardcoded
name loads FEX and then crashes (`c0000005`). Details below; no claim is made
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
| i386 `X86-32` via `wowbox64.dll` ×5 | 625–658 ms, **median 634 ms** |
| i386 `X86-32` ratio vs native | **16.7×** |
| Reboot, same disk (`ARM-42` / `X64-42` / `X86-32`) | 4583 / 121 / 1283 ms |
| 32-bit FEX via the `Wow64\x86` key | **not selected** (see blocker) |
| 32-bit FEX forced under `wowbox64.dll` | starts FEX, then `c0000005`, exit 5 |

Loaders, from `WINEDEBUG=+loaddll`:

- x86-64: `libarm64ecfex.dll`, banner `starting FEX (Hangover 11.16) based
  libarm64ecfex.dll`.
- i386, both the unmodified prefix and the run after setting
  `Wow64\x86=libwow64fex.dll`: `wowbox64.dll`, banner `WowBox64 arm64 v0.4.4
  (Hangover 11.16) with Dynarec`. The fixture prints `X86-32` anyway.
- The prefix's default key is `xtajit.dll`, which Hangover does not ship; Wine
  still loads `wowbox64.dll`, so the key is effectively ignored.

### Exact 32-bit FEX blocker

`strings /usr/lib/wine/aarch64-windows/wow64.dll | grep -i wowbox64` finds the
literal `wowbox64.dll`; the key value is not consulted by this Hangover build.
The optional `pnpm probe:wine32-fex-swap` backs up `wowbox64.dll`, copies
`libwow64fex.dll` over it, restarts `wineserver`, and runs the fixture. Result:
exit 5, no output, with

```
starting FEX (Hangover 11.16) based libwow64fex.dll
0024:err:seh:NtRaiseException Unhandled exception code c0000005 flags 0 addr 0x7bdee673
```

The original `wowbox64.dll` is restored and SHA-256 verified afterwards. This
is a forced substitution, not a supported configuration; it shows the shipped
FEX DLL is reachable but the 32-bit FEX path is not usable in this release.

Evidence: `results/2026-11-28T15-23-43Z-wine32.json` (full gate, packages,
loader hashes, registry, 5-run timings) and
`results/2026-11-28T15-25-33Z-fex-swap.json` (forced-FEX crash + restore).
The 2.7 GiB disk and the 293 MB tarball are gitignored/not committed.

### What this means

- **32-bit Windows programs are no longer an unmeasured gap.** A real i386 PE
  runs under stock Hangover at ~0.63 s per process, 16.7× native startup and
  ~67× faster than the earlier whole-Wine-under-Box64 x86-64 path (42.3 s).
- **Hangover's 32-bit FEX path remains unproven.** The only usable i386
  emulator in this build is Box64. Testing FEX requires a Hangover build whose
  `wow64.dll` selects it (or fixes for the crash), not a registry change.
- Next: a real 32-bit application/installer under `wowbox64.dll`; GUI/D3D still
  untested. Do not describe Hangover 11.16 as 32-bit-FEX capable.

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
5. Probes `x86-32.exe` with the **unmodified** prefix (expected to fail:
   `xtajit.dll` is absent), then sets `Wow64\x86` to `libwow64fex.dll`,
   measures ×5, sets it to `wowbox64.dll`, measures ×5. Each first run uses
   `WINEDEBUG=+loaddll`.
6. If both 32-bit paths fail, records exit codes, the exact Wine/loader error,
   `df`, prefix size, registry value and the installed DLL list.
7. Reboots and re-runs `ARM-42`, `X64-42` and `X86-32` on the same disk.

A run that cannot print `X86-32` is reported as `blocked`, not passed.

## Limits

- Startup of a 3 KiB console PE built with Zig; no GUI, D3D, audio, input,
  installer, anti-cheat or real application.
- Only the two Hangover i386 emulators; no standalone FEX/Box86 rootfs, no
  `wine32`/`libwine:i386` old-WoW64 path.
- The default `xtajit.dll` failure is expected from the package layout. Setting
  the registry key is a deliberate, documented configuration step, not a
  compatibility claim about a stock prefix.
