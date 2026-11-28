# FEX / Hangover gate — measured blocker

This experiment asked whether FEX or Hangover/ARM64EC can beat the measured
Box64 x86-64 Wine startup (42.3 s median for `X64-42`; see
`experiments/wine/README.md`) inside the same Debian 13 aarch64 Unkernel guest.
The answer so far is **blocked before the comparison**: Hangover 11.16 installs
and its loader reports a version, but `wineboot -u` page-faults on the 4 GiB
data disk, which is full at that point. No ARM-42 or X64-42 startup time was
measured, and none is claimed.

Evidence: `results/2026-11-28T14-36-28Z-fex-hangover.json` (small JSON; the
disk image, the 293 MB tarball and the installed tree are not committed).

## What Debian 13 aarch64 actually offers (measured)

`apt-cache policy fex-emu fex-emu-binfmt fex-emu-rootfs hangover-wine
hangover-libarm64ecfex` prints nothing and exits 0; `apt-cache search
--names-only '^(fex|hangover)'` is empty. Debian's `fex` source package is an
unrelated non-free field extractor (`20200429-1`). `box64` 0.3.4+dfsg-1 is the
only relevant emulator in trixie (`Installed-Size` 23,453 KiB); that is the
baseline already measured.

Two installable-but-not-Debian routes were inspected:

| Route | Identity | Notes |
| --- | --- | --- |
| Hangover release tarball | `hangover_11.16_debian13_trixie_arm64.tar`, 293,099,520 bytes, sha256 `b5493f59…e861a` | Four .debs: `hangover-wine 11.16~trixie` (2.4 GiB installed), `hangover-libarm64ecfex` (release notes say FEX 2608), `hangover-libwow64fex`, `hangover-wowbox64`, plus an unused DXVK 2.7.1 tarball. Native aarch64 Wine with ARM64EC; only application PE code is emulated. |
| FEX PPA (Ubuntu) | `fex-emu-armv8.0 2611.1-1~n` arm64 .deb, 3.4 MB, 20,164 KiB installed | Not in Debian. Ubuntu noble package with Qt5/t64 deps, plus `fex-emu-binfmt64`; needs an x86-64 FEX rootfs. FEX-2611.1's GitHub release has no binary assets; `rootfs.fex-emu.com` resolves (HTTP 200). Not attempted inside the guest. |

## What was measured

`pnpm test:fex` boots `debian.erofs` (sha256 `18e863fd…22db30d`) with 4096 MiB,
host networking and a data disk (4 GiB by default, matching the Wine gate),
probes apt, downloads the pinned tarball, installs the .debs, writes two 3 KiB
fixtures (x86-64 and aarch64 PE, source in `assets/echo42.c`) and runs
`wineboot -u` before the timed runs. Every step is asserted; a failure is
recorded as `blocked`, not passed.

| Step | Measurement |
| --- | --- |
| apt probe | no `fex-emu`/`hangover` packages; `box64` 0.3.4 available |
| Download (guest → GitHub) | 293,099,520 bytes in 7.3 s; sha256 matched |
| Install four .debs | 318.2 s, exit 0 |
| `hangover-wine` | 11.16~trixie, arm64, 2,372.8 MiB installed; `wine-11.16 (Hangover)` |
| Disk after install, .debs removed | 2.7 GiB used, 1.3 GiB free of 4.0 GiB |
| `wineboot -u` | **exit 53 in 19.1 s**, page fault; disk then 3.9 GiB used, 0 free (100%) |
| Second `wineboot -u` after cache/prefix cleanup | same page fault after 74.3 s; disk 100% full again |
| ARM-42 / X64-42 | not run; Wine cannot start without an initialized prefix |

Exact error from both attempts:

```
wine: created the configuration directory '/home/user/.wine-hangover'
wine: Unhandled page fault on read access to 0000000000000000 at address 00006FFFFDF1E2EC (thread 002c), starting debugger...
```

The likely cause is ENOSPC while creating the ~1.2 GiB prefix: 2.4 GiB of
Hangover plus the Debian overlay and the prefix do not fit in 4 GiB. That is a
disk-size blocker, **not** evidence that Hangover or FEX is incompatible with
Unkernel. `--disk 8` was added to the harness, but the 8 GiB retry was stopped
inside the timebox and produced no measurement.

## How to run it

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:fex                            # reproduces the 4 GiB blocker
pnpm test:fex --fresh --disk 8           # next attempt; not yet completed
```

Options: `--fresh` recreates the data disk, `--disk GiB` sizes it (default 4),
`--mem 4096`, `--runs 5`, `--no-reboot`, `--json FILE`. The data disk lives in
`.cache/` and is gitignored; the tarball is deleted after installation. For a
disk larger than the 4 GiB template the harness grows the sparse file and runs
`resize2fs /dev/wdb` in the guest (the data disk is a raw ext4 filesystem, not
a partitioned image). That `--disk 8` path was written but not exercised in the
recorded run.

`--disk 8` is the documented next step, not a result. If `wineboot` still
faults with room to spare, capture a `WINEDEBUG=+seh` backtrace and try
`--disk 12` once; if it succeeds, run the five ARM-42 and X64-42 samples and
compare the median with the 42.3 s Box64 baseline. If it cannot be made to
work, the honest conclusion is that Hangover/ARM64EC is not usable in this
guest and the measured Box64 path remains the only working x86-64 Wine route.

## What this does and does not prove

Proves: Debian trixie does not package FEX or Hangover; the pinned Hangover
11.16 trixie build downloads, verifies and installs on Unkernel's Debian
guest; its aarch64 Wine loader reports `wine-11.16 (Hangover)`; and the 4 GiB
disk used by the Wine gate is too small for the install plus prefix, with the
recorded page fault and disk state.

Does not prove: that Hangover/FEX cannot run an x86-64 PE on Unkernel (no
fixture ever reached Wine), any startup time, any performance comparison, or
graphics/audio/32-bit behaviour. The FEX PPA package and rootfs were not
installed or run.
