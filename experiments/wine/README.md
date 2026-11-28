# Wine smoke gate — measured evidence

This experiment answers the smallest question of Phase 5 (see
`docs/research/wine.md` §6): does Wine actually run inside Unkernel's Debian
guest, first as a native aarch64 build and then as x86-64 under Box64, and
what does each cost? Every number below comes from a single scripted run on
2026-11-28; the raw evidence is
`results/2026-11-28T14-09-17Z-wine-smoke.json` (checked in).

## How to run it

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:wine                           # ~10 min first run, needs network
```

`pnpm test:wine` is `node experiments/wine/run.mjs`. Options:

- `--fresh` — recreate the data disk (default keeps it, so packages survive
  across runs; Phase A then honestly refuses instead of re-measuring Wine
  that is no longer the aarch64 loader).
- `--phase native|x64|both`, `--mem 4096`, `--runs 5`, `--json FILE`.

The script boots the Debian image with unkernel's `createKernel`, host
networking (`backend: "direct"`), a file-backed data disk built from the
bundled ext4 template (4 GiB, sparse, gitignored under `.cache/`), 4096 MiB of
guest RAM, JIT on, no display. It asserts `ARM-42`/`X64-42`/persistence output
and exits non-zero if any expected string or exit code is missing. Nothing it
downloads or creates is committed: no Wine binary, no Windows image, no disk
image, no credentials.

## Environment (from the report)

- Host: Node v24.22.2, Linux 6.x x86-64, i5-11400F, JSPI + memory64 OK
  (`report.host.support`).
- Guest: Debian 13 (trixie), aarch64, unkernel 0.2.0-261127-3b71fa5,
  `debian.erofs` sha256 `18e863fd…22db30d`, 4096 MiB RAM, guest `nproc` 1.
- Boot with data disk: 466 ms; reboot on the populated disk: 413 ms.

## Phase A — native aarch64 Wine: PASSED

| Step | Measurement |
| --- | --- |
| `apt-get update` | 19.0 s |
| `apt-get install -y --no-install-recommends wine` | 127.9 s |
| Packages | `wine` 10.0~repack-6 (all), `wine64` 10.0~repack-6 (arm64), `libwine` 10.0~repack-6 (arm64, 515 MiB installed) |
| Loader check | `/usr/lib/wine/wine64` is an AArch64 ELF (`e_machine b7 00`), `wine64:arm64` installed |
| `wine --version` | `wine-10.0 (Debian 10.0~repack-6)`, exit 0 |
| `WINEPREFIX=… wineboot -u` | 27.2 s, exit 0, prefix 543 MiB |
| `wine cmd /c "echo ARM-42"` × 5 | exit 0, `ARM-42` every time; 496–525 ms, median 506 ms |

The prefix creation prints `wine: failed to open
L"C:\windows\syswow64\rundll32.exe": c0000135`. Debian trixie has no arm64
`wine32`, so this prefix is 64-bit-only; the failure is the missing WoW64
32-bit side and does not affect the 64-bit `cmd` runs above.

## Phase B — x86-64 Wine under Box64: PASSED (slow)

| Step | Measurement |
| --- | --- |
| `dpkg --add-architecture amd64` + `apt-get update` | 28.4 s |
| `apt-get install -y --no-install-recommends wine64:amd64 box64` | 223.7 s |
| Packages | `wine64` 10.0~repack-6 (amd64), `libwine` 10.0~repack-6 (amd64, 725 MiB), `box64` 0.3.4+dfsg-1 (arm64) |
| Box64 | `Box64 with Dynarec v0.3.4` |
| Loader check | `/usr/lib/wine/wine64` is an x86-64 ELF (`e_machine 3e 00`) |
| `box64 /usr/lib/wine/wine64 --version` | `wine-10.0 (Debian 10.0~repack-6)`, 148 ms |
| `box64 /usr/lib/wine/wine64 wineboot -u` | 154.5 s, exit 0, prefix 772 MiB |
| `box64 /usr/lib/wine/wine64 cmd /c "echo X64-42"` × 5 | exit 0, `X64-42` every time; 6.7 s then 41.7–44.7 s, median 42.3 s |
| Ratio vs native median | 83.7× |

Notes, all measured in the same guest:

- Installing `wine64:amd64` replaces the arm64 `wine64` loader (the package is
  Multi-Arch: foreign). Phase A was measured *before* the amd64 install; the
  harness then verifies the loader's ELF machine bytes and refuses to
  re-measure Phase A on a populated disk. `libwine` stays installed for both
  architectures.
- The x86_64 binfmt entry (`/usr/local/libexec/kw-binfmt`) is pre-registered
  by Unkernel and installs/invokes `box64` automatically; during the amd64
  install some maintainer scripts ran x86-64 host tools under Box64 that
  crashed (`Symbol … not found` in `glib-compile-schemas`, SIGSEGV), but apt
  completed and every subsequent Wine command worked.
- The first `cmd` run is 6.7 s and the steady state is ~42 s. An ad-hoc probe
  after the gate showed `wineserver64 -p0` staying alive with
  `services.exe`, `plugplay.exe`, `svchost.exe` and `winedevice.exe`
  running, and `X64-42` invocations still took 38–41 s with the server up —
  so the cost is per x86-64 client invocation (emulated DLL load and process
  setup), not just wineserver startup.
- Median startup 42.3 s is below the 120 s hard gate from the research, but
  83.7× native. That is the number to beat before any graphics or Steam work;
  FEX/Hangover (ARM64EC / native-Wine-with-emulated-app) is the documented
  candidate.

## Persistence: PASSED

`sync` + `sudo poweroff`, then a second boot on the same `data.img`:

- Guest boot on the populated disk: 413 ms.
- Root overlay upper/work live on the data disk:
  `upperdir=/data/distros/debian/upper`, 3.0 GiB used of 4.0 GiB (77%).
- `wine`, `wine64:amd64`, `libwine:arm64`, `libwine:amd64`, `box64` all still
  installed (`dpkg-query`), `/usr/bin/wine` still executable.
- `box64 /usr/lib/wine/wine64 cmd /c "echo X64-42"` after the reboot:
  exit 0, `X64-42`, 39.0 s.

So apt packages and the x64 prefix survive a reboot on the data disk (the
native prefix directory is also on the disk, but was not re-run afterwards
because the amd64 package replaced the arm64 loader). The disk image itself
is 3.5 GiB on the host and stays out of git.

## What this does and does not prove

Proves: Wine's Unix side works on Unkernel (wineserver, PE loader, prefix,
sockets, threads) for a 64-bit Windows console program, natively (aarch64)
and under Box64 (x86-64); the Debian repo carries everything needed; install
and execution costs are now measured; packages and prefixes persist across a
reboot on a data disk.

Does not prove: graphics (no D3D/GL was exercised; the run had `display:
false` and no guest GPU), audio, input, 32-bit Windows programs (no wine32),
Steam, anti-cheat, or any performance beyond `cmd /c echo`. Proton/DXVK remain
blocked on Vulkan 1.3 (see `docs/research/wine.md` §"What is currently
blocked").

## Next step (per the research's own decision rule)

The x86-64 Box64 path passed but is 83.7× native on process startup. Before
building any graphics on it, measure the ARM64-native alternative
(Hangover-style native aarch64 Wine + FEX-emulated application, or FEX's
Wine ARM64EC interface) on the same `ARM-42`/`X64-42` gates in this guest,
then keep whichever median startup wins. The first graphics gate after that:
boot Debian with Unkernel's guest GL (virgl→WebGL2) and a display, check the
GL version Wine sees, and run a wined3d D3D9 sample with byte-checked output;
D3D11/DXVK stays off until a real Vulkan 1.3 surface exists.
