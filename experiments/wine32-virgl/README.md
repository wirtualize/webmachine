# 32-bit Direct3D 9 over the browser guest's virgl

The combination of the two newest results: an i386 Windows D3D9 program under
Hangover WoW64/Box64, rendering through guest Mesa `virpipe` to virglrenderer
on the page's WebGL2 context.

## Result (2026-11-28)

**Passed, byte-exact.** The i386 probe prints the same frame hash as every
other D3D9 gate:

```
wined3d_adapter_init_gl_caps GL_RENDERER: "virgl (ANGLE (Google, Vulkan 1.3.0
  (SwiftShader Device (Sub...)"
device=HAL swvp window=hidden
adapter=Red Hat VirtIO GPU
present hr=0x00000000
inside=191,32,32 outside=0,0,64
nonzero=4096/4096 pitch=256 fnv1a32=7a1f26c5
D3D9-OK
[BOX64] WowBox64 arm64 v0.4.4 (Hangover 11.16) with Dynarec ...
```

The host side reports `virglrenderer (wasm) on WebGL 2.0` (SwiftShader WebGL2
on this machine). Two guest Mesa overrides are required, as in the x86-64
virgl gate: hide `GL_ARB_texture_multisample` (virglrenderer rejects wined3d's
MSAA array texture) and the sRGB extensions (otherwise the readback is
linear-to-sRGB encoded).

| Stage | Value |
| --- | ---: |
| Boot (`?gl=1&persist=1&disk=8&mem=2048`) | 9.0 s |
| Reused profile: Hangover download/install | skipped |
| Persisted prefix (`kernel32.dll` present) | reused, `wineboot` skipped |
| i386 D3D9 sample | 6.6–7.1 s |
| Whole warm run | 1.3 min |

The gate checks `system.reg` **and** `kernel32.dll`; a truncated prefix is
removed and rebuilt before the sample. Set `WM_WINEBOOT_TIMEOUT_MS` to extend
the cold-prefix budget (default 600 s); the i386 `wineboot` needs ~12 minutes
under Box64 on the UHD 620. Also put `WM_WINE32_VIRGL_PROFILE` on a large
filesystem, not `/tmp`: a 2.5 GB Hangover install overflowed shard's tmpfs
profile, turned the guest disk read-only and aborted dpkg
(`results/2026-11-28T20-13-11Z-wine32-virgl.json`). With the profile on
`/home/agent` (153 GiB free), the hardware run passed: `ANGLE (Intel ... UHD
620)` WebGL2, Wine `virgl (ANGLE (Intel ...))`, inside `191,32,32`, outside
`0,0,64`, `fnv1a32=7a1f26c5`
(`results/2026-11-28T20-30-58Z-wine32-virgl.json`). Evidence:
`results/2026-11-28T19-15-41Z-wine32-virgl.json` (first pass) and
`results/2026-11-28T19-39-42Z-wine32-virgl.json` (1.3 min warm run).

## Reproduce

```bash
pnpm install
node scripts/fetch-distro.mjs debian
pnpm test:wine32-virgl     # first run ~20 min (293 MB Hangover install); later runs reuse the profile
```

The gate uses a persistent browser profile
(`experiments/wine32-virgl/.profile`, gitignored), verifies the Hangover
tarball by SHA-256, installs Xvfb + Mesa, creates a Wine prefix and runs the
committed `experiments/wine32-d3d9/assets/d3d9-32.exe`. The verdict requires
Wine's `GL_RENDERER` to name virgl and the probe to print the exact pixels and
hash; `D3D9-OK` alone is never accepted.

## Limits

- One 64×64 fixed-function frame; no shaders, textures, depth or D3D11.
- Guest WebGL2 is SwiftShader on this host; no hardware-GPU virgl claim.
- Box64 startup dominates (6.6 s for the sample); this is a functional proof,
  not throughput. No game, installer or audio/input path.
