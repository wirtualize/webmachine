# ADR-0006: Direct3D 9 runs through the guest's virgl renderer

- Status: accepted
- Date: 2026-11-28

## Context

Wine's `wined3d` needs an OpenGL context for Direct3D 9. In the browser guest,
Unkernel exposes OpenGL through guest Mesa `virpipe`, which talks to
virglrenderer/wasm on one page `WebGL2` context (ADR-0004). The guest has no
GPU passthrough and no X/Wayland desktop.

An initial gate failed before reaching `wined3d`: `glxinfo -B` exits 1 under
`virpipe` because its final `XGetImage` probe is rejected (`BadMatch`, opcode
73). That is a probe bug, not a context-creation failure: Wine creates a GLX
context and reports the renderer in its own log.

Two virglrenderer/Mesa behaviours blocked the sample after that:

1. `wined3d` creates a multisample array texture for the swapchain, which
   virglrenderer rejects with error 28 (`Multisample array textures need
   multisample textures`); Wine then hangs.
2. With the guest's sRGB extensions visible, `wined3d` selects sRGB render
   targets and the D3D9 readback is linear-to-sRGB encoded: the clear
   `RGB(0,0,64)` reads back as `RGB(0,0,137)` (upstream Wine MR !12729 covers
   the related blit behaviour, after Wine 10.0).

## Decision

Run the byte-checked D3D9 probe inside the browser guest under Xvfb with
`GALLIUM_DRIVER=virpipe` and these guest Mesa overrides:

```
MESA_EXTENSION_OVERRIDE="-GL_ARB_framebuffer_srgb -GL_EXT_sRGB \
 -GL_EXT_sRGB_write_control -GL_EXT_texture_sRGB \
 -GL_EXT_texture_sRGB_decode -GL_ARB_texture_multisample"
```

The gate accepts a pass only when:

- Wine's `wined3d_adapter_init_gl_caps GL_RENDERER` names `virgl`;
- the probe reports a `HAL` device and `Present` `S_OK`;
- the inside/outside pixels and the FNV-1a hash match the llvmpipe reference
  (`7a1f26c5`), never `D3D9-OK` alone.

`glxinfo -B` remains an informational diagnostic. The gate uses a persistent
browser profile (8 GiB data disk) and repairs a truncated Wine prefix
(`system.reg` + `kernel32.dll`) before retrying the sample once.

The same harness covers native ARM64 Wine (x86-64/ARM64 sample) and, with
Hangover WoW64/Box64, the i386 sample.

## Consequences

- Positive: a real D3D9 HAL device, `Present` and a byte-exact frame now run
  over guest virgl, on software WebGL2 (SwiftShader) and hardware WebGL2
  (Intel UHD 620 via ANGLE/Vulkan), with identical hashes.
- The overrides are guest-driver workarounds, not Wine patches. A newer Wine or
  virglrenderer may make them unnecessary; the gate keeps the byte check so
  that change is measurable.
- Scope is one 64×64 fixed-function frame. There is no page presentation,
  desktop, D3D11/DXVK, audio or input; performance is not claimed.
- Hardware virgl needs a browser with hardware WebGL2 and a working Vulkan
  driver; headless Chromium otherwise falls back to SwiftShader.

## References

- `experiments/d3d9-virgl/` (native ARM64 gate, software and hardware)
- `experiments/wine32-virgl/` (i386 through Hangover WoW64/Box64)
- `experiments/wine32-d3d9/` (i386 on llvmpipe, Node)
- `docs/d3d9.md`, ADR-0004, ADR-0005
