# ADR-0005: Hangover/ARM64EC is the preferred x86-64 Wine path

- Status: accepted
- Date: 2026-11-28

## Context

The measured Box64 route runs x86-64 Wine on aarch64 by translating the whole
Wine userspace: native `ARM-42` took ~0.51 s, but `X64-42` took **42.3 s**
(83.7× native). That cost is dominated by process startup, exactly what Wine is
heavy on. FEX/Hangover offers a better shape: Hangover runs native aarch64 Wine
and emulates only the application's x86-64 PE through ARM64EC and its bundled
FEX (`libarm64ecfex.dll`).

## Decision

Adopt **Hangover 11.16 ARM64EC/FEX** as the preferred x86-64 Wine route inside
the Unkernel Debian guest. Keep the measured Box64 route as a fallback. Do not
build a custom FEX rootfs until a real application needs one.

Requirements: an **8 GiB** data disk (4 GiB fills during prefix creation), the
293 MB Hangover trixie tarball with SHA-256 verification, and a ~95 s prefix
creation on first use. A prebuilt/persistent image should remove the first-run
install/prefix cost later.

## Evidence

`experiments/fex/results/2026-11-28T15-00-06Z-fex-hangover.json` (Debian 13
aarch64, Unkernel, 4 GiB RAM, 8 GiB disk, host networking):

- `wine-11.16 (Hangover)`; `wineboot -u` 95.1 s, exit 0.
- Native `ARM-42` 5/5, median **36 ms**.
- x86-64 `X64-42` 5/5, median **66 ms** (1.8× native), with
  `WINEDEBUG=+loaddll` showing `libarm64ecfex.dll` and `starting FEX`.
- Box64 baseline 42,300 ms → Hangover/FEX is **~641× faster** on this startup
  fixture.
- Reboot on the same disk: `ARM-42` 3.4 s, `X64-42` 121 ms.

A follow-up 32-bit gate (2026-11-28) runs a real i386 PE (`X86-32`) 5/5 through
Hangover's `HODLL=wowbox64.dll` at **683 ms** median (18.5× native; an earlier
run measured 634 ms). The documented `HODLL=libwow64fex.dll` does select the
32-bit FEX DLL, but the runtime crashes with `c0000005` before the fixture, so
the 32-bit FEX path is unusable in 11.16. "Hangover/FEX" is precise for
x86-64; 32-bit currently means Hangover/WoW64/Box64.

These are 3 KiB console PEs, not GUI, D3D, audio, installer or real-application
tests. They prove the loader/startup architecture, not game compatibility.

## Consequences

Positive: x86-64 Wine startup is no longer the blocker; process-heavy Windows
applications become plausible. Negative: Hangover is a large third-party
install (2.4 GiB), needs an 8 GiB disk and a slow first prefix, is GPL/LGPL
licensed (see notices), and remains unproven for graphics, 32-bit and real
apps. The next gate is a byte-checked wined3d D3D9 sample through guest
virgl/WebGL2; D3D11/DXVK still need a Vulkan 1.3-class surface.
