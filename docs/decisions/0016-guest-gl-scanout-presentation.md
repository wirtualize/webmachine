# ADR-0016: Present a guest GL client's scanout without a per-frame readback

- Status: accepted
- Date: 2026-12-29
- Extends: ADR-0004 (guest GL opt-in and virglrenderer on WebGL2)

## Context

ADR-0004 gave the guest Mesa a real virglrenderer renderer on one page
WebGL2 context, with frames read back to the guest by `glReadPixels`/vtest.
It did not present a guest KMS client's GL output in the display canvas.

With Unkernel's virtio-gpu 3D side (`gl: true` and `gpu: true` on a
WebGL2-capable browser), `GpuRenderer` blits the guest's scanout texture into
its own WebGL2 drawing buffer on each `RESOURCE_FLUSH` and takes it as an
`ImageBitmap` with `transferToImageBitmap()` (no CPU readback). The demo needs
to choose how that bitmap reaches the page's display canvas, and how to keep
guest-driven sizes and WebGL contexts bounded.

## Decision

1. **Default page presentation: `GpuScanout.drawFrame()` into the 2D canvas.**
   Unkernel's `GpuRenderer` owns the WebGL2 drawing buffer and takes an
   `ImageBitmap`; the SDK exposes `machine.gpu.scanout` and
   `machine.gpu.drawFrame(context, force)`. The page's `ScanoutPresenter`
   draws the latest bitmap with `ctx.drawImage()` using
   `globalCompositeOperation = "copy"` (XRGB, no blending). Nothing is read
   back to the CPU each frame; the guest's own readback remains the oracle for
   the byte-comparison gate.
2. **Requirement:** presenting guest GL in the page needs **both** `gl: true`
   and `gpu: true` plus a WebGL2-capable browser (`?gl=1&gpu=1` in the demo).
   `gl` alone is readback; `gpu` alone is 2D KMS with dumb buffers.
3. **Display events:** repeated display-change reports with the same size,
   stride and format are skipped only on machines with `gpu` enabled, and only
   when the display **source** (fb0/2D framebuffer, 2D scanout, 3D scanout) is
   also unchanged. A same-size source switch is a real display event and
   advances `displaySeq`/`frameView.modeSeq`.
4. **Bounds:** guest-driven width/height are limited to 8192 px per side and
   33,554,432 px total (8K UHD, ≤128 MiB RGBA). The bound is enforced before
   Unkernel allocates: inline virtio-gpu `notify` commands are sanitized
   (`gpu-guard.ts`), raw `GpuRenderer.call/post` calls are rejected
   (`scanout.ts`), `onDisplay`/`frame()`/`frameView()`/`readFrame()` refuse
   out-of-range modes, and the page checks again before resizing its canvas or
   building `ImageData`.
5. **Context lifecycle:** a per-machine `gl.module` wrapper records every
   `Module.virgl.init(gl)` context, including renewals after a loss. On normal
   exit, late boot failure, or an unpresented machine, `GlContextTracker`
   releases all recorded contexts; release is terminal and loses late renewal
   contexts immediately.
6. **Guest probe:** `tests/guest-gl/glscanout.c` renders a static quadrant
   pattern through GBM/EGL, saves its own `glReadPixels` reference, checks that
   `eglSwapBuffers` succeeded, and holds the KMS scanout so the page canvas can
   be compared pixel-for-pixel and by screenshot quadrants.

## Measured alternatives

`tests/bench/guest-gl.mjs` (schema `wm-guest-gl/2`) ran an unmodified Debian
`kmscube` on Chromium 159 / SwiftShader (host load average ~6–7, with load
warnings recorded; software renderers, `hardware: false`; no WebGPU adapter,
so the WebGPU variant skipped). Each variant presented its own visible canvas
for 5 s after warm-up:

| Variant | 640×480 median / p95 main-thread ms | 1280×720 median / p95 main-thread ms | Notes |
| --- | ---: | ---: | --- |
| `bitmap-2d` (chosen) | **0.03 / 0.05** | **0.035 / 0.055** | `drawFrame` bitmap + `drawImage`, no CPU readback |
| `bitmaprenderer` | 9.60 / 13.94 | 27.36 / 30.47 | `transferFromImageBitmap` |
| `webgpu-external` | skipped | skipped | no WebGPU adapter in this run |
| `readback-2d` | 5.57 / 7.09 | 18.77 / 24.96 | GPU readback + `putImageData` |
| `dumb-buffer-2d` (no `gl`) | 1.73 / 2.57 | 4.11 / 7.00 | guest llvmpipe KMS dumb buffer |

Every non-skipped variant passed the canvas checks (`nonBlank: true`,
`changed: true`, distinct hashes), the guest renderer contained `virgl` for
`gl=1`, and `problems` was empty. Results:
`bench/results/2026-12-29T18-31-44-611Z-guest-gl.json` (`dirty: false`, commit `c11139e`).

## Consequences

Positive: live page presentation of a guest GL KMS client with near-zero page
main-thread cost on the chosen path, strict source-aware display events, and
bounded guest-driven memory/contexts. `bitmap-2d` is what the demo uses; the
other variants remain benchmarked for comparison.

Negative: presentation requires `gl` + `gpu` + WebGL2 (no 3D on a non-WebGL2
browser), worker-mode command bounds depend on a version-pinned transformation
of Unkernel's kernel-worker script (the inline guard cannot reach the worker),
and these measurements are SwiftShader software numbers on a loaded host, not
a hardware GPU frame-rate claim.
