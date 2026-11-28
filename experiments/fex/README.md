# FEX / Hangover gate — measured

This experiment compares the measured Box64 x86-64 Wine startup (42.3 s median
for `X64-42`; see `experiments/wine/README.md`) with Hangover 11.16 ARM64EC,
which runs native aarch64 Wine and emulates only the x86-64 application through
its bundled FEX (`libarm64ecfex.dll`).

**Result: Hangover/ARM64EC/FEX works on Unkernel's Debian 13 aarch64 guest and
is dramatically faster for process startup.** The 4 GiB disk used by the first
Wine gate is too small (the install plus prefix fills it and `wineboot`
page-faults); an 8 GiB disk completes.

| Measurement | Value |
| --- | ---: |
| Hangover version | `wine-11.16 (Hangover)` |
| Install four .debs | 338.5 s, exit 0 |
| Hangover installed size | 2,372.8 MiB (`hangover-wine`), plus ARM64EC/FEX libs |
| Data disk | 8 GiB; 2.7 GiB used after install |
| `wineboot -u` / prefix | 95.1 s, exit 0, 2.5 GiB prefix |
| Native aarch64 `ARM-42` ×5 | 35–64 ms, **median 36 ms** |
| x86-64 `X64-42` under ARM64EC/FEX ×5 | 60–81 ms, **median 66 ms** (1.8× native) |
| Box64 baseline | **42,300 ms** median |
| Startup improvement vs Box64 | **~641× faster** |
| Reboot persistence | packages intact; `ARM-42` 3.4 s, `X64-42` 121 ms |

`WINEDEBUG=+loaddll` proves the x86-64 fixture loads
`libarm64ecfex.dll` and prints `starting FEX (Hangover 11.16) based
libarm64ecfex.dll`; the output is `X64-42`. The native control loads the same PE
without FEX. The fixtures are 3 KiB console programs built with Zig; this is a
startup/loader result, not a graphics or real-application claim.

Evidence: `results/2026-11-28T15-00-06Z-fex-hangover.json` (small JSON; the
data disk, tarball and installed tree are gitignored/not committed).

## What Debian 13 aarch64 actually offers

`apt-cache policy fex-emu fex-emu-binfmt fex-emu-rootfs hangover-wine
hangover-libarm64ecfex` and an apt search for `^(fex|hangover)` are empty;
Debian's `fex` source is an unrelated non-free field extractor. `box64`
0.3.4+dfsg-1 is the only relevant emulator in trixie. Hangover's release
tarball is the installable route:

- `hangover_11.16_debian13_trixie_arm64.tar`, 293,099,520 bytes, sha256
  `b5493f5903ab3c05f78bf4c03b06ac0005eb26f732437748c1592fefa45e861a`
- `hangover-wine 11.16~trixie` (2,372.8 MiB), `hangover-libarm64ecfex`
  (FEX 2608 per release notes), `hangover-libwow64fex`,
  `hangover-wowbox64`.

A standalone FEX PPA package exists for Ubuntu but was not needed; Hangover
embeds the FEX path it uses.

## How to run it

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:fex --fresh --disk 8           # ~8-10 min: install, prefix, 5+5 runs, reboot
```

Options: `--fresh` recreates the data disk, `--disk GiB` sizes it (default 4;
8 GiB is required for Hangover), `--mem 4096`, `--runs 5`, `--no-reboot`,
`--json FILE`. The data disk lives in `.cache/` and is gitignored; the tarball
is deleted after installation. For a disk larger than the 4 GiB template the
harness grows the sparse file and runs `resize2fs /dev/wdb` in the guest.

## Limits

- One 3 KiB x86-64 console PE; no GUI, D3D, audio, input or real application.
  The 32-bit PE follow-up is `experiments/wine32/` (Box64 WoW64 works; FEX is
  blocked in 11.16).
- Prefix creation is still 95 s and the install is ~5.6 min; only steady-state
  startup is fast. A prebuilt/persistent image would remove that first-run cost.
- The guest disk must be ≥8 GiB; this is outside the default browser data-disk
  size and would need a user/opt-in image.
- FEX is exercised only through Hangover's ARM64EC DLL, not as a standalone
  FEX/rootfs setup.
- No Windows image, Steam client, anti-cheat or Vulkan 1.3 path is involved.
