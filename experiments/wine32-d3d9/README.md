# 32-bit Direct3D 9 — i386 wined3d under Hangover WoW64/Box64

This gate answers the next compatibility question: does **32-bit Direct3D 9**
work through Hangover's WoW64 path, not just a console PE? It reuses the disk
installed by the 32-bit gate (`pnpm test:wine32 --fresh --disk 8`) and runs the
committed i386 `d3d9-32.exe` three times in a headless Xvfb session with Mesa
llvmpipe.

## Result (2026-11-28)

**Passed 3/3, byte-exact.** Same frame hash as the x86-64 llvmpipe and browser
virgl gates:

```
device=HAL swvp window=hidden
adapter=NVIDIA GeForce GTX 470
present hr=0x00000000
inside=191,32,32 outside=0,0,64
nonzero=4096/4096 pitch=256 fnv1a32=7a1f26c5
D3D9-OK
[BOX64] WowBox64 arm64 v0.4.4 (Hangover 11.16) with Dynarec ...
```

| Measurement | Value |
| --- | ---: |
| Fixture | `PE machine 0x014c`, 71,680 B, SHA-256 `7a663391…fdd21` |
| Wine | `wine-11.16 (Hangover)` |
| Loader | `HODLL=wowbox64.dll` (Box64, i386) |
| Renderer | Xvfb `:99` + Mesa `llvmpipe (LLVM 19.1.7, 128 bits)`, `Accelerated: no` |
| Run 1 | 29.9 s (cold Box64 dynarec) |
| Runs 2–3 | 12.3 s and 11.2 s |
| Verdict | HAL device, `Present` S_OK, inside `191,32,32`, outside `0,0,64`, 4096/4096, `7a1f26c5`, 3/3 |

Evidence: `results/2026-11-28T18-48-43Z-wine32-d3d9.json`.

This is the first 32-bit D3D9 result in the project. It is llvmpipe (software)
under Xvfb, not the browser's virgl, and not a game.

## Reproduce

```bash
pnpm install
node scripts/fetch-distro.mjs debian
pnpm test:wine32 --fresh --disk 8   # once: Hangover + prefix on the 8 GiB disk
pnpm test:wine32-d3d9              # ~1 min warm: 3 runs
```

The gate installs `xvfb xauth x11-utils mesa-utils libgl1-mesa-dri
libglx-mesa0 libgl1` in the guest (network needed), starts Xvfb `:99`, writes
the fixture over the guest's stdin, verifies its SHA-256, and parses the probe's
own output. A run without `D3D9-OK`, the exact pixels and the hash is blocked;
`D3D9-OK` alone is never accepted.

The fixture is built from the shared source
`experiments/d3d9/assets/d3d9probe.c` by `assets/build.sh` (Zig 0.16,
`x86-windows-gnu`); the script rejects a PE whose machine is not `0x014c`.

## Limits

- One 64×64 frame, one fixed-function triangle; no shaders, textures, depth,
  multi-frame, resize, audio, input or D3D11/DXVK.
- Software llvmpipe only; Box64 startup dominates (11–30 s per process), so the
  timings are loader costs, not rendering throughput.
- This is the 32-bit WoW64/Box64 path; the x86-64 ARM64EC/FEX path is covered
  separately by `experiments/d3d9` and `experiments/d3d9-virgl`.
- No claim about real 32-bit games, anti-cheat, installers or Steam.
