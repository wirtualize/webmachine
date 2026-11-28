# Direct3D 9 gate — wined3d under Hangover on Debian 13 aarch64

This gate asks the question `docs/guest-gl.md` and ADR-0005 leave open: after a
guest OpenGL path exists, can a real Direct3D 9 application create a device,
render and read back the frame under Hangover 11.16's wined3d? The fixture is a
60 KiB x86-64 console PE (`PE machine 0x8664`) that creates an `IDirect3D9`
object and a HAL device on a 64×64 window, clears to `RGB(0,0,64)`, draws one
fixed-function triangle, calls `Present`, then pulls the backbuffer back with
`GetRenderTargetData` + `LockRect` and prints the RGB of an inside and an
outside pixel plus a hash of the 4096-pixel frame.

**Result: passed, 3/3, with a byte-checked frame — but on Mesa `llvmpipe`, not
on virgl.** The Node harness has no browser WebGL2 context, so Unkernel's
virgl/WebGL2 renderer is unavailable; wined3d talks GLX to Xvfb's software
rasteriser. This is a real wined3d D3D9 device and frame, not a virgl result.

## Measured (2026-11-28, 8 GiB disk, Debian 13 aarch64)

| Measurement | Value |
| --- | ---: |
| Hangover version | `wine-11.16 (Hangover)` |
| Hangover packages | `hangover-wine 11.16~trixie` (2,372.8 MiB), `hangover-libarm64ecfex`/`libwow64fex` 11.16 |
| Install four .debs (first setup) | 381.6 s, exit 0 |
| `wineboot -u` / prefix | 94.5 s, exit 0, 2.5 GiB prefix |
| Xvfb + Mesa install (cold / warm) | 45.1 s / 4.1 s |
| Disk after install | 5.2 GiB of 8 GiB used |
| GL renderer (`glxinfo -B` under Xvfb) | `llvmpipe (LLVM 19.1.7, 128 bits)` |
| GL version | `4.5 (Compatibility Profile) Mesa 25.0.7-2+deb13u1` |
| D3D9 device | `HAL`, software vertex processing, hidden 64×64 window |
| wined3d adapter identifier | `NVIDIA GeForce GTX 470`, vendor `0x10de`, device `0x06cd` |
| `Present` | `S_OK` (`0x00000000`) |
| Sample runs | 5198 / 5342 / 5435 ms, **median 5342 ms**, 3/3 `D3D9-OK` |
| Pixel inside / outside | `RGB(191,32,32)` / `RGB(0,0,64)` (exact clear colour) |
| Frame | 4096/4096 non-zero pixels, pitch 256, `fnv1a32=7a1f26c5` (identical every run) |
| Diagnostic with `WINEDEBUG=+d3d9,+d3d` | 10.3 s, exit 0, trace shows wined3d GL context create/delete |
| virpipe attempt (expected unavailable) | exit 134, `lost connection to rendering server on 8 read -1 22` |

The frame hash was identical across the three runs, and the harness parses the
pixels independently of the sample's `D3D9-OK` token.

## Renderer distinction (llvmpipe, not virgl)

`glxinfo -B` under Xvfb reports Mesa `llvmpipe (LLVM 19.1.7, 128 bits)` and
`Accelerated: no`. wined3d therefore rasterises through llvmpipe's GL 4.5.
An explicit `GALLIUM_DRIVER=virpipe glxinfo -B` aborts with
`lost connection to rendering server on 8 read -1 22`: Mesa's `virpipe` driver
expects the vtest bridge to a virglrenderer host, and this Node harness does not
start one. In the browser page, Unkernel's `gl: true` path is the one that
provides that host on WebGL2 (`docs/guest-gl.md`), and it was not exercised here.

So this result proves:

- Hangover's ARM64EC Wine loads `d3d9.dll`/`wined3d.dll` and creates a D3D9 HAL
  device for an x86-64 PE under FEX;
- Clear + triangle + Present + `GetRenderTargetData` produce the expected
  pixels through Mesa llvmpipe;
- a D3D9-class workload can run at all in the Unkernel guest.

It does **not** prove D3D9 over virgl/WebGL2, hardware acceleration, a game,
D3D11/DXVK, or page presentation.

## How to run it

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:d3d9 --fresh --disk 8          # ~10 min: install, prefix, Xvfb, sample
# after the first run, skip install/prefix:
pnpm test:d3d9 --reuse --disk 8
```

Options: `--fresh`, `--reuse`, `--disk GiB` (default 8), `--mem 4096`,
`--runs N` (default 3), `--reboot` (off by default for this gate), `--json FILE`.
The 8 GiB sparse disk lives in `.cache/` and is gitignored; the Hangover tarball
is downloaded inside the guest and verified against its SHA-256
(`b5493f59…e861a`, 293,099,520 bytes).

## Fixture

`assets/d3d9probe.c` builds with Zig 0.16:

```sh
cd experiments/d3d9/assets
./build.sh
# PE machine 0x8664 (x86-64)
# 151e9129…ae3ab8  d3d9-64.exe
```

The harness re-checks the COFF Machine field before installing the sample.
`D3D9-OK` is printed only after the readback passes; the harness additionally
parses the pixels and rejects a run whose outside pixel is not the clear colour
or whose inside pixel equals it.

## Limits

- One 64×64 frame, one fixed-function triangle, clear + Present + readback. No
  shaders, textures, depth buffer, multiple frames, resizing, audio, input or
  real application.
- **llvmpipe, not virgl.** Software rasterisation under Xvfb; `Accelerated: no`.
  A browser-page virgl D3D9 gate remains open. No performance claim follows from
  the 5.2–5.4 s per process, which is dominated by Wine/FEX startup.
- The adapter string `NVIDIA GeForce GTX 470` is wined3d's identifier for this
  GL renderer, not a physical GPU in the guest.
- The passing run reused the 8 GiB disk (`--reuse`) after the install/prefix
  phase measured above; persistence across reboot was not re-run in this gate.
- Requires network (Hangover tarball, Debian packages) and an 8 GiB disk;
  excluded from default CI.
- No Windows image, Steam, anti-cheat or D3D11/DXVK involvement.
