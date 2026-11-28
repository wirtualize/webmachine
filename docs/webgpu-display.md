# WebGPU display presentation

Status: 2026-11-28. Implemented for the Unkernel `/dev/fb0` framebuffer with a
2D canvas fallback. This is **framebuffer presentation only**: it does not
accelerate guest OpenGL, Vulkan or the emulated CPU, and the app does not claim
guest 3D or Windows acceleration.

Design background, capability matrix and the original measurements are in
[`docs/research/webgpu.md`](research/webgpu.md).

## What changed

1. **`WebMachine.frameView()`** (`packages/core/src/frame-view.ts`) returns a
   borrowed `FrameView` over Unkernel's framebuffer bytes:
   `{ width, height, stride, format: "xrgb8888", data, modeSeq }`.
   `DisplayHost.pixels()` already returns a `Uint8Array` over the kernel's wasm
   memory with no pixel copy; the SDK now exposes that as a typed view. It is
   valid only until the kernel runs again and must not be retained. Worker mode
   returns `null` (frames cross the boundary by message), as does a scanout
   whose pixels are not in this thread's memory. `frame()` / `readFrame()` are
   unchanged.

2. **`WebGpuPresenter`** (`apps/web/src/present-webgpu.ts`) owns one device,
   one canvas and one `bgra8unorm` source texture per guest mode. Per frame it
   does exactly:

   ```
   queue.writeTexture(bgra8unorm source, view.data, bytesPerRow: view.stride)
   render full-screen triangle -> textureSampleLevel(nearest) -> vec4f(rgb, 1.0)
   queue.submit
   ```

   No `ImageData`, no `getImageData`, no CPU BGRA→RGBA swizzle, no per-frame
   texture allocation, no `mapAsync` or `onSubmittedWorkDone` in the loop. The
   alpha channel is forced to 1 because the guest's X byte is not alpha.

3. **App wiring** (`apps/web/src/main.ts`): `?webgpu=1` (or `?webgpu=auto`)
   tries the presenter; the default stays 2D. The WebGPU canvas is a separate
   element, so a failed `getContext("webgpu")`, configure, first present or
   device loss can switch back to the already-working 2D canvas without
   recreating contexts. Capability is reported as `webgpu` only after the first
   successful `present()`; the reason for any fallback is exposed by
   `window.__webmachine.display.info()`.

## Verified output

`tests/browser/display-webgpu.spec.ts` boots Alpine, runs `glimmer`, and
compares the WebGPU offscreen readback against `machine.frame()` (the 2D
reference) **byte for byte**: `maxChannelDiff = 0`,
`channelsDifferent = 0`, alpha never 0, sampled colours > 20. It also tests
fallback when `navigator.gpu` is absent, when `requestAdapter()` returns null,
and after a real device loss (`GPUDevice.destroy()`).

The verifier intentionally uses an offscreen `rgba8unorm` texture plus
`copyTextureToBuffer`. In headless Chromium on this host a WebGPU **page
canvas** can composite blank even while the device, shaders and readback work,
so a screenshot would be a false signal. `scripts/probe-webgpu.mjs` records
which parts work (page canvas, OffscreenCanvas, readback) with honest errors.

## Chromium flags

```
--enable-unsafe-webgpu
--use-angle=swiftshader
--enable-unsafe-swiftshader
--use-vulkan=swiftshader
--enable-features=Vulkan
```

Without these, default headless Chromium exposes `navigator.gpu` but
`requestAdapter()` returns `null`. With them the adapter is
`google/swiftshader` (software Vulkan), preferred canvas format `rgba8unorm`,
`maxTextureDimension2D` 8192. `playwright.config.ts` applies the flags only to
the `chromium-webgpu` project; `pnpm test:webgpu` runs that project.

## Measurements

Host: 11th Gen Intel Core i5-11400F VM, no usable GPU (`bochs-drm`), Chromium
159.0.8154.6, Playwright 1.65.1, SwiftShader. `pnpm bench:display` with
`--frames=600`, `glimmer` at 640×480 (89–95 distinct frames per run), six runs
on 2026-11-28. Median is the CPU work inside one frame; fps is wall-clock rAF
rate (59.8–60.0). These are **software** numbers and an upper bound on
real-GPU upload cost, not a GPU performance claim.

| Path | Median of six run medians | Range of run medians | maxChannelDiff |
| --- | ---: | ---: | ---: |
| 2D, `frame()` allocation each frame (research baseline) | 1.190 | 1.160–1.415 | 0 |
| 2D, reused `frame(out)` buffer (app default) | 0.823 | 0.800–0.980 | 0 |
| **WebGPU page canvas** (`writeTexture` + draw) | **0.808** | 0.630–1.245 | **0** |
| WebGPU offscreen target (same upload, no swapchain) | 0.748 | 0.665–0.890 | 0 |

The committed runs are `bench/results/2026-11-28T12-25-46Z-display-webgpu.json`
(the 0.630 ms run that reproduces the research figure) and
`bench/results/2026-11-28T12-32-20Z-display-webgpu.json` (the final run, all
checks green).

Honest reading:

- The WebGPU path removes the per-frame allocation and CPU swizzle and beats
  the **allocating** 2D path by roughly a third (1.19 → 0.81 ms median).
- Against the **buffer-reusing** 2D path it is only marginally ahead
  (0.808 vs 0.823 ms) and the ranges overlap: on this software adapter the
  page-canvas swapchain costs enough to erase most of the win. Some runs were
  slower than 2D. This is SwiftShader, not a GPU result.
- The offscreen (no-swapchain) run is the research prototype's shape and is
  consistently faster than the page-canvas run when the compositor is busy,
  which localises the remaining cost to software presentation rather than
  upload/shader work.
- The earlier research figure (0.63 ms vs 1.24 ms) is reproducible but was the
  fastest of six runs, not the median. Treat 0.6–0.9 ms as the software range.

## Limitations

- **Software only here.** No hardware WebGPU adapter on this host. Firefox and
  Safari presentation are untested.
- **Worker mode uses 2D.** A `WorkerKernel` has no in-thread framebuffer view;
  `frameView()` returns `null` and the app reports
  `worker mode has no in-thread framebuffer view`. A SharedArrayBuffer ring is
  the future path, not implemented.
- **Guest GPU readback is out of scope.** A virtio-gpu/GL scanout that is not
  in this thread's memory also yields no `FrameView`.
- **Headless page-canvas capture is unreliable.** Tests verify the offscreen
  readback, not the compositor. A headed GPU job is still required to prove
  compositor pixels.
- **No damage tracking.** Static guest screens still upload every frame; the
  presenter has no way to know whether the guest changed a pixel.
- **`frameView()` aliases guest memory.** Upload in the same synchronous turn;
  retaining it across an `await` can mix two guest frames.
