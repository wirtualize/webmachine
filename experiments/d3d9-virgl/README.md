# D3D9 over the page's virgl/WebGL2 renderer (browser gate) — BLOCKED

**No D3D9 frame ran over the browser's virgl path.** This directory records the
attempt, its harness and the exact blockers. It does not claim a virgl D3D9
result. The byte-checked D3D9 frame that does pass runs on Mesa **llvmpipe**
under the Node harness; see `docs/d3d9.md`.

## Why this gate exists

The Node D3D9 gate (`experiments/d3d9/`) proves Hangover/wined3d can create a
D3D9 HAL device, clear, draw and read back a frame, but only through Xvfb +
Mesa llvmpipe: Node has no WebGL2 context, so Unkernel ignores `gl: true`
(`docs/guest-gl.md`). A browser page booted with `?gl=1&persist=1` is the only
place where guest Mesa `virpipe` reaches virglrenderer/wasm on WebGL2. This gate
tries to run the same sample there.

## Attempt A — native ARM64 Wine 10.0 (Debian arm64)

Environment: Debian 13 aarch64, 2048 MiB RAM, 4 GiB persistent data disk,
cross-origin isolated page, `?gl=1&persist=1&display=0`.
Packages installed over the Wisp relay: `wine wine64 xvfb xauth mesa-utils
libgl1-mesa-dri libglx-mesa0 libgl1` (exit 0, 175.9 s).

| Item | Value |
| --- | ---: |
| Boot (page load → `running`) | 822 ms |
| Package install | 175.9 s, exit 0 |
| Wine | `wine-10.0 (Debian 10.0~repack-6)` |
| `wineboot -u` | **exit 53**, 21.6 s |
| Prefix | `/home/user/.wine-d3d9`, 463 MiB, `system.reg` absent |
| Disk | 1.4 GiB of 4.0 GiB used |
| D3D9 builtins | `d3d9.dll` 1,339,392 B and `wined3d.dll` 20,692,992 B under `/usr/lib/aarch64-linux-gnu/wine/aarch64-windows/` |

`wineboot` fails before the prefix is usable:

```
wine: created the configuration directory '/home/user/.wine-d3d9'
wine: failed to open L"C:\windows\syswow64\rundll32.exe": c0000135
```

Debian trixie has no arm64 `wine32`; the 32-bit `rundll32` step cannot run and
the prefix never gets `system.reg`. The builtins are present — the earlier
`ls /usr/lib/wine/*/d3d9.dll` probe simply used the wrong path; Debian keeps
them under `/usr/lib/aarch64-linux-gnu/wine/aarch64-windows/` — but without a
working prefix the ARM64 sample was not run. Evidence:
`results/2026-11-28T16-12-06Z-d3d9-virgl.json`.

## Attempt B — x86-64 Wine 10.0 under Box64 (proven 4 GiB path)

To avoid the missing arm64 WoW64, the next attempt followed
`experiments/wine`: `dpkg --add-architecture amd64`, then
`wine64:amd64 libwine:amd64 box64 xvfb xauth mesa-utils
libgl1-mesa-dri libglx-mesa0 libgl1` plus the amd64 GL stack. The install ran
for 241.4 s and then failed during unpack:

```
dpkg: error processing archive .../wine64_10.0~repack-6_amd64.deb (--unpack):
 unable to securely remove '/var/lib/dpkg/tmp.ci': Read-only file system
dpkg: error: unable to create new file '/var/lib/dpkg/status-new': Read-only file system
E: Sub-process /usr/bin/dpkg returned an error code (2)
```

At that point the guest reported **1.3 GiB used of 4.0 GiB, 2.7 GiB available
(32%)**, so this is not an out-of-space failure. The overlay root (`upperdir`
on `/data`) and `/var/lib/dpkg` were writable at boot (`touch` succeeded in a
separate Node boot of the same image), but the overlay turned read-only partway
through unpacking the ~270 packages. `wine64:amd64` and `libwine:amd64` were
left half-installed, `box64` was present, and no D3D9 sample ran. The raw
report for this run was discarded while pruning; the exact console output is
quoted above and the package/df values were read from its command record
(`libwine amd64` with no version, `box64 0.3.4+dfsg-1`, `df` 1.3G used /
2.7G avail).

## Attempt C — 8 GiB browser data disk (`?disk=8`)

`persistenceSizeMiB`/`?disk=8` was added and the gate rerun. The larger disk
fixed the read-only failure: the browser guest installed the arm64 Wine/Xvfb/
Mesa stack in 170.1 s, created a 15.7 s prefix, and left 7.0 GiB free. The
blocker moved to the display/GLX path:

```
libGL: Can't open configuration file /etc/drirc
Failed to create /home/user/.cache for shader cache (Read-only file system)
X Error of failed request: BadMatch (invalid parameter attributes)
  Major opcode of failed request: 73 (X_GetImage)
```

The `llvmpipe` control on the same Xvfb works (`llvmpipe (LLVM 19.1.7, 128
bits)`, accelerated: no). No D3D9 sample ran in that attempt. Evidence:
`results/2026-11-28T16-45-53Z-d3d9-virgl.json`.

`glxinfo -B`'s final `XGetImage` probe is what fails; GLX context creation
itself works under virpipe, which Wine proved in the next attempt.

## Attempt D — D3D9 passes byte-exact over virgl

Wine's own log, not `glxinfo`, is the renderer proof. With Xvfb running and
`GALLIUM_DRIVER=virpipe`, wined3d logs:

```
wined3d_adapter_init_gl_caps GL_RENDERER: "virgl (ANGLE (Google, Vulkan 1.3.0
  (SwiftShader Device (Sub...)"
```

(The host WebGL2 is SwiftShader on this machine; the guest renderer is virgl.)

Two changes were needed to get a frame:

1. **Hide `GL_ARB_texture_multisample`** (`MESA_EXTENSION_OVERRIDE`). Without
   it, wined3d asks for a multisample array texture and virglrenderer rejects
   it: `vrend_resource_create: Multisample array textures need multisample
   textures (28)`. Wine then hangs until killed.
2. **Hide the sRGB extensions** (`-GL_ARB_framebuffer_srgb -GL_EXT_sRGB
   -GL_EXT_sRGB_write_control -GL_EXT_texture_sRGB
   -GL_EXT_texture_sRGB_decode`). With only (1), the D3D9 clear `0,0,64`
   reads back as `0,0,137` and the triangle `191,32,32` as `225,99,99` —
   exactly `1.055 * c^(1/2.4) - 0.055`. wined3d had selected sRGB render
   targets and enabled `GL_FRAMEBUFFER_SRGB`; hiding texture sRGB read/decode
   support makes it choose linear formats. (The same sRGB blit defect is
   under review upstream as MR !12729; this is a guest-driver workaround, not
   a Wine patch.)

Measured 3/3 (ARM64 `d3d9-arm64.exe`, native arm64 Wine 10.0, virgl on
WebGL2, Xvfb `:99`):

```
device=HAL swvp window=hidden
adapter=Red Hat VirtIO GPU
present hr=0x00000000
readback=sysmem-blit
inside=191,32,32 outside=0,0,64
nonzero=4096/4096 pitch=256 fnv1a32=7a1f26c5
D3D9-OK
```

Wine's `wineboot` still cannot open `syswow64\rundll32.exe` (the Debian arm64
Wine has no `wine32`), but the ARM64 PE needs no 32-bit Wine and the D3D9
device works.

`fnv1a32=7a1f26c5` is the same hash as the llvmpipe gate: the frame is
byte-identical, so the earlier sRGB-encoded readback was a format-selection
problem, not a rendering difference. Each run is ~1.8 s after the guest is
booted. Evidence:
`results/2026-11-28T18-20-46Z-d3d9-virgl.json`,
`results/2026-11-28T18-21-31Z-d3d9-virgl.json` and
`results/2026-11-28T18-22-15Z-d3d9-virgl.json` (3/3, same hash). A cold run
from an empty browser profile also passed (`18-46-40Z`): 255 s Wine install,
27 s prefix, 2.4 s sample, 326 s total. The gate was also rerun on shard with
**hardware** WebGL2 (Intel UHD 620, ANGLE/Vulkan, Mesa 26.0.8): host WebGL2
`ANGLE (Intel, Vulkan 1.4.335 (UHD 620 ...))`, Wine
`virgl (ANGLE (Intel, ...))`, same `fnv1a32=7a1f26c5`, 4.49 s sample, 443 s
cold (`results/2026-11-28T19-30-07Z-d3d9-virgl.json`). The older
`18-11`/`18-15` reports are kept as the blocked sRGB state before the second
override.

## What was not measured

- No pixel output without the two guest Mesa overrides: the default sRGB path
  is encoded and is not counted as a pass.
- No llvmpipe control in the browser. The separate Node gate already measures
  llvmpipe (`docs/d3d9.md`); it is not a virgl result.
- No performance claim and no GUI/desktop or D3D11/DXVK.

## Harness

- `d3d9-virgl.spec.ts` — Playwright gate. It boots
  `/?distro=debian&gl=1&persist=1&disk=8&mem=2048&display=0` in a persistent
  browser profile, installs Wine + Xvfb + Mesa over the test Wisp relay,
  starts Xvfb, requires Wine's `GL_RENDERER` to name the virgl renderer, then
  parses the sample's `Present`, inside/outside pixels and FNV hash itself
  (`D3D9-OK` alone is never accepted). The committed state targets native
  ARM64 Wine; the Box64 variant was the second attempt.
- `playwright.config.ts` — separate config so `pnpm test:browser` never picks
  this up.
- `assets/d3d9-arm64.exe` — `PE machine 0xaa64`, 19,456 B, built by
  `assets/build.sh` from `experiments/d3d9/assets/d3d9probe.c`. The existing
  x86-64 `experiments/d3d9/assets/d3d9-64.exe` (`0x8664`) is the fallback.
  `D3D9_LOCKABLE=1` switches the probe to a direct lockable-backbuffer
  readback (used to isolate the sRGB blit); the byte-exact run uses the normal
  `GetRenderTargetData` path.

```bash
pnpm install
node scripts/fetch-distro.mjs debian     # 74 MiB image, gitignored
pnpm test:d3d9-virgl                     # passes 3/3 byte-exact (~40 s warm)
```

The gate needs network and an 8 GiB browser data disk (persistent profile); it
is excluded from
`pnpm test:browser` and push CI. No OS image, Wine binary or disk is committed.
Only the small JSON report and the 19 KiB ARM64 fixture are.
