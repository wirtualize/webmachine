# ADR-0004: Guest OpenGL is opt-in through Unkernel's virglrenderer

- Status: accepted
- Date: 2026-11-28

## Context

Unkernel ships virglrenderer 1.3.0 compiled to wasm and a host-side `GlHost`.
When `gl` is passed to `createKernel()`, the guest's Mesa `virpipe` driver
connects over vsock to a vtest server on one page `OffscreenCanvas` WebGL2
context; frames come back to the guest by readback. The wasm module
(`virgl.mjs`/`virgl.wasm`) is GPL-2.0-or-later and does not load unless asked.

WebMachine's framebuffer path is independent and already works in 2D and
WebGPU. Guest GL is a different device: it makes Mesa inside the guest real,
but it does not present anything in the page canvas. Booting Alpine by default
and pretending GL works would be false; Alpine has no Mesa packages, and its
in-RAM overlay is too small for them.

The `vk` (Vulkan→WebGPU) path was left out: it needs a WebGPU device and its
frame path is also readback, and this pass had no evidence to justify wiring it.

## Decision

1. `MachineSpec.gl` and `MachineSpec.gpu` are explicit booleans, both default
   false, forwarded unchanged to `createKernel()`. There is no automatic
   enabling based on distro or browser.
2. The SDK exposes `machine.gl` as the renderer status (state, renderer and
   WebGL2 strings, load time, error). `machine.kernel.gl` remains the escape
   hatch for `ready`, `loaded`, `load()`, stats and the virtio-gpu side.
3. `capabilities.graphics` lists `virgl` only when the machine actually got a
   GL host. In Node the backend logs and ignores `gl`; the SDK drops the claim
   and `machine.gl` is undefined.
4. The demo opt-in is `?gl=1` (and `?gpu=1`). It prefers the Debian image when
   `?gl=1` has no explicit distro, and states when the image is missing. The
   status bar reports off/idle/loading/ready/failed; failures are visible, not
   silently downgraded.
5. The reproduction is a separate optional gate, `pnpm test:gl`, outside push
   CI and `pnpm test:browser`. It installs Debian's Mesa packages at runtime
   over the test Wisp relay; it skips only when the Debian image is absent.

## Evidence

`docs/guest-gl.md`, `tests/browser/guest-gl.spec.ts`, `tests/guest-gl/glframe.c`:
Debian 13.7 + Mesa 25.0.7, `eglinfo -B -p surfaceless` renderer
`virgl (ANGLE ...)`, GLES 3.0, and a 64×64 two-triangle GLES2 draw whose
`glReadPixels` returns 4096 non-zero pixels (left red `230,51,51`, right green
`51,230,76`). Host renderer: `virglrenderer (wasm) on WebGL 2.0 ...` on
SwiftShader. Gate: 1.3 min; boot 0.9 s; apt update+install 72–76 s.

## Consequences

Positive: a real guest OpenGL renderer with an honest opt-in, a status API and
a reproducible gate; no change to the default boot, 2D or WebGPU paths.
Negative: guest GL is functional only (readback, no page presentation), slow
under software WebGL2, needs a 4 GiB data disk and Debian Mesa at runtime, and
the GPL-2.0-or-later renderer module is now on the product path when enabled
(the notice was already recorded). `gpu: true`, worker mode, context-loss
recovery and performance remain unverified.
