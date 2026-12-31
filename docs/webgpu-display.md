# WebGPU display presentation

Status: 2026-12-31. Implemented for the Unkernel `/dev/fb0` framebuffer with a
2D canvas fallback. Both paths do rectangle damage tracking, and both are
measured at 640×480, 1280×720 and 1920×1080. The full-frame damage compare now
runs in a small WebAssembly SIMD module over a two-slot shadow copy instead of
a JavaScript loop (2026-12-31; browser re-measure pending). This is
**framebuffer presentation only**: it does not accelerate guest OpenGL, Vulkan
or the emulated CPU, and the app does not claim guest 3D or Windows
acceleration.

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
   FrameDamageTracker.inspect(view)
     none    -> queue.submit(one full-screen draw)              # no upload
     partial -> queue.writeTexture(source, sub-rect, origin)     # damage only
     full    -> queue.writeTexture(source, whole frame)          # first/resize/large
   render full-screen triangle -> textureSampleLevel(nearest) -> vec4f(rgb, 1.0)
   queue.submit
   ```

   No `ImageData`, no `getImageData`, no CPU BGRA→RGBA swizzle, no per-frame
   texture allocation, no `mapAsync` or `onSubmittedWorkDone` in the loop. The
   alpha channel is forced to 1 because the guest's X byte is not alpha.

3. **Rectangle damage tracking.** `FrameDamageTracker` keeps a copy of the
   frame last written to the texture and compares the new view with it. It
   reports one of three outcomes:

   - **none** — every visible byte is equal; the texture is reused and only the
     draw is submitted (`skippedUploads`).
   - **partial** — the bounding box of all changed pixels. One
     `queue.writeTexture` with `origin: { x, y }`, the frame's own
     `bytesPerRow` (stride) and `size: { width, height }` writes just that
     rectangle. Rows of the upload are rows `y … y+h-1` of the view and the API
     reads the first `width * 4` bytes of each, so the layout is the frame's.
   - **full** — a first frame (no baseline), a resize/stride change, a view
     shorter than `stride * (height - 1) + width * 4`, a stride that is not a
     whole number of pixels (a sub-rectangle cannot be texel-aligned), or a
     bounding box covering at least `FULL_UPLOAD_RATIO` (50%) of the frame. The
     last case is a heuristic: a full write is correct for any frame, and a
     nearly frame-sized box would copy the same bytes with extra row
     arithmetic. The scan stops as soon as the box reaches that ratio.

   Only visible pixels are compared. A row's padding past `width * 4` is never
   read by `writeTexture`, and the last row may be truncated to `width * 4`;
   the scan clamps each row to the view so it never reads outside it. The box
   is a single bounding rectangle, not a minimal set: a sprite that moves
   produces one box that covers its old and new position (both really changed
   in the guest framebuffer).

   **The compare itself** (`apps/web/src/damage-scan.ts`): on a word-aligned
   view the tracker uses a 496-byte WebAssembly SIMD module (`v128` loads and
   `i32x4.ne`, 16 bytes per iteration) over a `WebAssembly.Memory` holding two
   frame slots. `inspect()` copies the borrowed view into the unused slot
   (native memcpy) and scans it against the baseline slot; `commit()` swaps the
   slots instead of copying the baseline again. The module is hand-assembled
   by `scripts/build-damage-scan-wasm.mjs` (which embeds the source of the
   bytes and has a `--check` mode) and cross-checked against the JavaScript
   implementation in `apps/web/test/damage-scan.test.ts`, which also runs the
   generator's `--check` so embedded bytes cannot drift. Engines without wasm
   SIMD, allocation/copy failures, oversized frames (safe-integer layout math
   rejects anything past the wasm32 memory limit instead of wrapping a 32-bit
   offset), and non-word-aligned strides fall back to the JavaScript scan, so
   byte-exactness never depends on the module. The
   `damageMs` statistic includes the staging copy as well as the scan.
   `display.info().damageScan` reports the engine that actually performed the
   most recent scan (`"wasm"` or `"js"`; absent before any scan and while the
   scanout presenter owns the display), and the display benchmark re-reads it
   after the timed frames and records/prints it.

   `present()` is the only caller that counts upload statistics. `verify()`
   and `renderOffscreen()` always upload the whole frame (their semantics are
   unchanged) and they re-commit the damage baseline, because they overwrite
   the same source texture that `present()` diffs against.

   The **2D fallback** has a matching `Canvas2dPresenter`
   (`apps/web/src/present-2d.ts`). It reuses the same `FrameDamageTracker` over
   `frameView()`, but converts only the damage rectangle from the guest's
   little-endian B, G, R, X bytes to RGBA and calls
   `putImageData(image, rect.x, rect.y)` for that rectangle. An unchanged frame
   does no conversion and no canvas write. The old whole-frame
   `machine.frame()` + `putImageData(0, 0)` path remains for worker mode and as
   the benchmark baseline. Both presenters expose the same
   `uploads`/`partialUploads`/`skippedUploads`/`uploadedPixels` counters.

4. **Statistics** (`display.info().stats`, all cumulative since creation):

   | Field | Meaning |
   | --- | --- |
   | `frames` | successful `present()` calls |
   | `uploads` | frames that reached `queue.writeTexture` (full or partial) |
   | `partialUploads` | of those, sub-rectangle writes; `uploads - partialUploads` are whole-frame writes |
   | `skippedUploads` | frames drawn from the previous upload because no visible byte changed |
   | `uploadedPixels` | pixels written by `writeTexture` (a full frame counts `width*height`) |
   | `presentedPixels` | pixels drawn (`width*height` per `present()`) |
   | `lastUploadPixels`, `lastUploadRect` | the most recent upload's area/rectangle; 0/`undefined` on a skip |
   | `uploadMs`, `lastUploadMs` | CPU time in the damage scan **plus** `writeTexture` |
   | `damageMs`, `lastDamageMs` | the scan (and, on the wasm path, the staging copy) alone; a subset of `uploadMs` |
   | `drawMs`, `lastDrawMs` | encode + `queue.submit` |

   `uploadedPixels / presentedPixels` is the honest measure of how much the
   damage path saves; the benchmark and the browser gate read that ratio.

5. **App wiring** (`apps/web/src/main.ts`): `?webgpu=1` (or `?webgpu=auto`)
   tries the presenter; the default stays 2D. The WebGPU canvas is a separate
   element, so a failed `getContext("webgpu")`, configure, first present or
   device loss can switch back to the already-working 2D canvas without
   recreating contexts. Capability is reported as `webgpu` only after the first
   successful `present()`; the reason for any fallback is exposed by
   `window.__webmachine.display.info()`. `display.benchDamage(frames, variant)`
   and `display.damageProbe()` drive synthetic frames through the real
   presenter for the benchmark and the Playwright gate.

## Verified output

`tests/browser/display-webgpu.spec.ts` boots Alpine, runs `glimmer`, and
compares the WebGPU offscreen readback against `machine.frame()` (the 2D
reference) **byte for byte**: `maxChannelDiff = 0`,
`channelsDifferent = 0`, alpha never 0, sampled colours > 20. It also presents
the same guest bytes twice and requires the second to be a *skip*.

A second test drives three presents of a deterministic 640×480 synthetic frame
through the real presenter and asserts the reported damage accounting: the
first present is a whole-frame write (307 200 px), a 2×2 change at (320, 240)
is one 2×2 sub-rectangle writing exactly 4 px at that origin, and the identical
frame again is a skip. The synthetic frame's stride is `width * 4 + 64`, so the
sub-rectangle's rows are proven to advance by the frame stride and not by
`width * 4`. Byte-exactness is checked twice: the **accumulated source
texture** (read back with `copyTextureToBuffer`, after the partial writes, not
after a fresh full upload) must equal the frame byte for byte, and the offscreen
`rgba8unorm` readback must equal the expected RGBA with alpha 255. It skips
(like the other tests) when no WebGPU adapter exists.

The suite also tests fallback when `navigator.gpu` is absent, when
`requestAdapter()` returns null, and after a real device loss
(`GPUDevice.destroy()`).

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

### Rectangle damage (measured 2026-11-29)

Same host and flags, `node tests/bench/display.mjs --frames=600` (run from a
worktree dev server, all checks green). Three runs, medians of 600 rAF turns;
the host is shared, so treat single-run differences under ~0.2 ms as noise.
Every run byte-checks its own frames twice: the offscreen readback of the last
frame equals the expected RGBA with `maxChannelDiff = 0`, and the **source
texture itself** — read back with `copyTextureToBuffer` after all the partial
writes — equals the last frame byte for byte (`sourceMaxByteDiff = 0`), so a
wrong origin/stride/size cannot hide behind a final full upload.

Real guest content (`glimmer`, 640×480, 91–95 distinct frames per run) with
damage tracking versus the same frames with a forced whole-frame upload:

| Run | Path | Median | Upload avg | Pixels uploaded | Partial / skipped |
| --- | --- | ---: | ---: | ---: | ---: |
| 10:36 | `webgpu` (tracking) | 1.100 ms | 0.595 ms | **1.6%** (2976308 / 184320000) | 244 / 356 |
| 10:36 | `webgpu-full` (forced, no scan) | 2.000 ms | 0.933 ms | 100% | 0 / 0 |
| 10:38 | `webgpu` (tracking) | 1.490 ms | 0.695 ms | **1.6%** (2976308 / 184320000) | 244 / 356 |
| 10:38 | `webgpu-full` (forced, no scan) | 1.860 ms | 0.822 ms | 100% | 0 / 0 |
| 10:42 | `webgpu` (tracking) | 1.730 ms | 0.615 ms | **1.6%** | 237 / 363 |
| 10:42 | `webgpu-full` (forced, no scan) | 1.915 ms | 0.819 ms | 100% | 0 / 0 |

`glimmer` only repaints a small region on most frames, so the tracker skips
roughly 60% of the uploads and writes 1.6% of the pixels on the rest. On this
software adapter that is 1.1–1.8× faster than uploading every frame.

Synthetic worst case: one 64×64 block moving 3 px per frame on 640×480 (the
block and the area it leaves behind change, so the box is 67×67 = 4489 px):

| Run | Variant | Median | Pixels uploaded | Median upload | Scan |
| --- | --- | ---: | ---: | ---: | ---: |
| 10:34 | partial | 1.885 ms | **1.6%** (19.5 KiB/frame) | 4489/frame | 0.505 ms |
| 10:34 | forced full | 1.805 ms | 100% (1200 KiB/frame) | 307200/frame | 0 |
| 10:36 | partial | 2.075 ms | **1.6%** (19.5 KiB/frame) | 4489/frame | 0.505 ms |
| 10:36 | forced full | 1.800 ms | 100% (1200 KiB/frame) | 307200/frame | 0 |
| 10:38 | partial | 1.880 ms | **1.6%** (19.5 KiB/frame) | 4489/frame | 0.495 ms |
| 10:38 | forced full | 1.880 ms | 100% (1200 KiB/frame) | 307200/frame | 0 |
| 10:42 | partial | 1.720 ms | **1.6%** (19.5 KiB/frame) | 4489/frame | 0.490 ms |
| 10:42 | forced full | 1.735 ms | 100% (1200 KiB/frame) | 307200/frame | 0 |

Honest reading:

- The partial path uploads 68× fewer pixels, but on SwiftShader at 640×480 the
  **whole-frame `writeTexture` is already cheap** (a 1.2 MB memcpy), while the
  damage scan is a 1.2 MB compare in JavaScript that costs ~0.5 ms — as much as
  or more than the copy it saves. Net: between break-even (0.99×) and ~15%
  slower for a scene that changes 1.6% of its pixels every frame.
- Where the guest is mostly static (`glimmer`), skipping uploads entirely wins:
  the scan is paid once per frame but ~60% of frames avoid `writeTexture`
  altogether (1.1–1.8× faster than a forced full upload).
- The scan cost scales with frame bytes; so does `writeTexture`. At 640×480 in
  software neither dominates. On a hardware adapter `writeTexture` becomes a
  PCIe-side copy and the balance can differ; that has not been measured here.
- Full-frame scenes are cheap again: the scan bails out as soon as the bounding
  box reaches 50% of the frame, so a frame that changes everywhere pays about
  half a scan before the whole-frame upload.

Committed runs: `bench/results/2026-11-29T10-34-48Z-display-webgpu.json`,
`...10-36-32Z-display-webgpu.json`, `...10-38-03Z-display-webgpu.json`,
`...10-42-22Z-display-webgpu.json`.

### 720p+ and 2D rectangle damage (measured 2026-12-04)

`pnpm bench:display` now also runs the synthetic 64×64 moving block through
both paths at 640×480, 1280×720 and 1920×1080, with damage tracking and with
forced whole-frame writes. Every run byte-checks its own pixels: the WebGPU
offscreen readback and the accumulated source texture, or the 2D canvas
readback, must equal the expected RGBA with `maxChannelDiff = 0`. The guest
`glimmer` loop additionally measures the 2D damage path (`2d-damage`) against
the old whole-frame paths (`2d-reuse`, `2d-alloc`).

Host: the same Linux host, Chromium 159.0.8154.6, `google/swiftshader`
(software Vulkan; **no system Vulkan ICD is installed here, so the Intel UHD
620 hardware path could not be re-measured**). Six hundred rAF turns per row,
one run; the host is shared, so differences under ~0.2 ms are noise. The
median is the CPU work inside one `present()`, not the rAF interval.

Real guest (`glimmer`, 640×480, 92–99 distinct frames):

| Path | Median | Pixels uploaded | Partial / skipped |
| --- | ---: | ---: | ---: |
| 2D, whole frame, reused buffer (`2d-reuse`) | 3.075 ms | 100% | — / — |
| 2D, whole frame, allocating (`2d-alloc`) | 4.240 ms | 100% | — / — |
| **2D, damage rectangle (`2d-damage`)** | **1.760 ms** | **1.8%** | 236 / 363 |
| WebGPU, damage (`webgpu`) | 2.005 ms | 1.8% | 243 / 356 |
| WebGPU, forced full (`webgpu-full`) | 1.775 ms | 100% | 0 / 0 |
| WebGPU offscreen, no swapchain | 1.715 ms | 100% | — / — |

Synthetic moving block (600 frames, first frame necessarily full):

| Path | Size | Damage median | Uploaded px/frame | Uploaded % | Full median | Damage / full |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 2D | 640×480 | 2.110 ms | 4 994 | 1.63% | 5.150 ms | **0.41×** |
| 2D | 1280×720 | 6.365 ms | 6 018 | 0.65% | 10.990 ms | **0.58×** |
| 2D | 1920×1080 | 13.145 ms | 7 938 | 0.38% | 23.895 ms | **0.55×** |
| WebGPU | 640×480 | 2.515 ms | 4 994 | 1.63% | 1.745 ms | 1.44× |
| WebGPU | 1280×720 | 9.565 ms | 6 018 | 0.65% | 5.500 ms | 1.74× |
| WebGPU | 1920×1080 | 18.335 ms | 7 938 | 0.38% | 2.320 ms | 7.90× |

Honest reading:

- **The 2D fallback now wins clearly.** It writes 0.4–1.6% of the pixels and is
  **1.7–2.4× faster** than its own forced-full path at every measured size.
  The damage scan (1.8 ms at 640×480, 11.5 ms at 1080p) is cheaper than the
  full-frame RGBA swizzle + `putImageData` it replaces (5.2 / 23.9 ms).
- **The WebGPU path is still scan-bound in software.** A full `writeTexture` is
  queued to SwiftShader and measured cheaply at the CPU (`2.32 ms` for a
  1080p frame, though the compositor throttles the rAF loop to ~9 fps), while
  the JavaScript compare that finds the rectangle costs 16.4 ms at the same
  size. So the rectangle saves 260× of the uploaded bytes but is slower in
  wall-clock terms for a scene that changes every frame. It still wins for a
  mostly static guest, where ~60% of uploads are skipped entirely
  (`2d-damage`/`webgpu` on `glimmer`).
- **Why add 2D damage if WebGPU is scan-bound?** The fallback is the default
  path and the only path in worker mode, and there the whole-frame work is a
  CPU swizzle plus a canvas write, which damage tracking genuinely removes.
- **Hardware remains unmeasured on this host.** The earlier Intel UHD 620
  numbers in STATUS.md were recorded when a Vulkan ICD was present; this
  environment has only Chromium's bundled SwiftShader ICD, and
  `--enable-features=Vulkan` still reports `google/swiftshader`. No GPU
  throughput claim is made from the numbers above.

Committed run: `bench/results/2026-12-04T07-58-18Z-display-webgpu.json`
(the pre-change full-frame baseline is
`bench/results/2026-12-04T01-08-54Z-display-webgpu.json`).

### SIMD damage scan (implemented 2026-12-31, browser re-measure pending)

The 2026-12-04 measurements left the JavaScript compare as the bottleneck at
720p+ (16.4 ms scan at 1920×1080 against a 2.3 ms full `writeTexture`). The
tracker now keeps the baseline and a staging slot in one `WebAssembly.Memory`
and compares them with a 496-byte wasm SIMD module; `commit()` swaps the slots,
removing the old full-frame baseline copy as well. The copy of the borrowed
`FrameView` into the staging slot (native memcpy) is the only per-frame full
copy and is included in `damageMs`.

Measured on Node 26 on this shared host (not a browser run; the host load was
high, so take these as a ratio, not an absolute benchmark), tracker
`inspect()` + `commit()` on a 1920×1080 XRGB8888 frame:

| Scene | Engine | Median | Min |
| --- | --- | ---: | ---: |
| unchanged | JavaScript | 12.8 ms | 11.8 ms |
| unchanged | wasm SIMD + staging copy | **4.3 ms** | **3.8 ms** |
| moving 64×64 block | JavaScript | 105 ms | 11.6 ms |
| moving 64×64 block | wasm SIMD + staging copy | **24.7 ms** | **5.3 ms** |

The wasm path is about 2.5–3× cheaper at 1080p on this host; the isolated
module scan alone measured ~2.5 ms for a full 1080p compare and the staging
copy ~1.4 ms, versus ~10 ms for the optimized JavaScript compare. The browser
numbers under SwiftShader and the hardware-Vulkan re-measure still have to be
taken with `pnpm bench:display`; `tests/bench/display.mjs` now records
`damageScan` and prints it, and `synthetic` stats keep reporting
`medianDamageMs` per size.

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
- **Damage tracking is still a full-frame compare.** The guest exposes no
  dirty information (`unkernel`'s `DisplayHost` only lends `pixels()`), so
  every presented frame still copies the view into the staging slot and
  compares every visible byte, now with wasm SIMD instead of a JavaScript
  loop. The two frame slots cost about `2 × width × height × 4` bytes of
  WebAssembly memory (16 MiB at 1920×1080) per tracker/presenter. Engines
  without wasm SIMD use the slower JavaScript scan; non-word-aligned strides
  always use it. Unchanged frames pay the copy + scan to skip the upload; the
  worst case for a scene with small changes is measured above. The rectangle
  is a single bounding box: two distant changes merge into a large box (and at
  50% of the frame the presenter writes the whole frame instead). The 2D
  fallback uses the same scan, where skipping the full-frame swizzle +
  `putImageData` more than pays for it at 640×480–1920×1080.
- **Browser re-measure pending for the SIMD scan.** The wasm change was
  validated with Node unit tests and a Node microbenchmark; the browser
  `bench:display` run under SwiftShader (and the hardware Vulkan ICD run) had
  not been re-executed in this worktree. `damageScan` in the report says which
  engine the page actually used.
- **720p+ is measured, not a hardware claim.** 1280×720 and 1920×1080 are
  byte-exact on both paths under SwiftShader. The WebGPU copy is queued in
  software, so its CPU time understates the real GPU copy cost, and the
  headless compositor throttles tall frames (~9–28 fps); on a hardware adapter
  the scan/copy balance is unmeasured here.
- **`frameView()` aliases guest memory.** Upload in the same synchronous turn;
  retaining it across an `await` can mix two guest frames.
