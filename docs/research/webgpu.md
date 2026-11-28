# WebGPU: presentation, guest graphics and the D3D path

Status: research report, 2026-11-28. Read-only investigation plus this file; no
other WebMachine file was changed. Written against `main` at `ebb8fe8` and the
pinned `unkernel@0.2.0-261127-3b71fa5`.

Scope: what WebGPU can do in browsers in 2026, what the WebMachine display path
costs today, how a low-copy WebGPU presenter should be built, which guest
graphics stacks are real (virgl→WebGL2, Vulkan→WebGPU, VMware SVGA→WebGPU), and a
staged plan with acceptance tests. It separates what was measured here from
vendor claims, and it does not claim Windows or GPU compatibility that was not
reproduced.

Companion documents: `ARCHITECTURE.md`, `ROADMAP.md` (Phase 3),
`docs/research/x86-strategy.md` (sections 9 and 11.6),
`docs/research/unkernel.md`, `docs/decisions/0002-x86-backend.md`.

---

## 0. Executive summary

1. **WebGPU is a shipping API on every major engine in 2026, but not on every
   platform, and Linux is the weakest desktop platform.** Chrome/Edge 113+
   (Windows, macOS, ChromeOS), Linux Intel Gen12+ from Chrome 144 and NVIDIA on
   Wayland from 147; Firefox 141+ on Windows, 145/147 on Apple-silicon macOS,
   Linux Nightly only; Safari 26+ on macOS 26/iOS 26/visionOS 26.
   **[docs]** (`gpuweb` implementation-status wiki, MDN BCD, caniuse).
2. **This host has no usable hardware WebGPU.** `nvidia`/`amd` are absent;
   `/dev/dri/card0` is `bochs-drm`. Headless Chromium 159 exposes *no adapter*
   until `--enable-unsafe-webgpu` is passed, and then it is SwiftShader
   (software). Every WebGPU number in this report is therefore a software
   number: an upper bound on CPU-side cost and a pessimistic baseline for a real
   GPU. **[measured]**
3. **WebGPU compute, textures, buffer mapping and shader compilation work
   headlessly here; page-canvas presentation does not.** With
   `--enable-unsafe-webgpu`, configuring a page canvas and calling
   `getCurrentTexture()` destroys the device
   (`A valid external Instance reference no longer exists`). With the
   SwiftShader-Vulkan flag set the device survives but the composited canvas
   reads back blank; an `OffscreenCanvas` WebGPU swapchain *does* work and
   reads back correctly. This matches upstream reports
   (Chromium issue 575926500; luma.gl #2874). **[measured]** **[docs]**
4. **The current display path is not the bottleneck at 640×480, and it will
   become one at 1080p.** With `glimmer` running, `machine.frame()` +
   `new ImageData(...)` + `putImageData` costs **1.24 ms/frame median** at
   640×480 and holds 60 fps. The same live frame uploaded straight from wasm
   memory into a `bgra8unorm` texture and drawn full-screen costs **0.63 ms**
   median. The CPU swizzle alone is 5.7–5.9 ms at 1920×1080. **[measured]**
5. **The best low-copy path is not the one usually proposed.** Uploading with
   `queue.writeTexture` from a `Uint8Array` view over the guest's wasm memory
   (or over a `SharedArrayBuffer`) beats a mapped-buffer ring:
   0.63 ms vs 2.00 ms at 640×480. `copyBufferToTexture` also requires
   256-byte-aligned rows, which breaks at 800×600; `writeTexture` does not.
   `GPUBuffer.mapAsync` cannot be kept in a per-frame loop without stalls;
   `mapSync` exists only as an experimental Chrome 145 worker feature.
   **[measured]** **[docs]**
6. **“Zero copy” is not achievable end to end.** WebGPU cannot wrap wasm linear
   memory as a `GPUBuffer`, so Dawn always copies the upload into its own
   staging memory. What *is* achievable is: no JS-side allocation, no CPU colour
   swizzle, no `ImageData`, and no `postMessage` — one view + one upload + one
   full-screen draw. The measured output is **byte-identical** to the current
   RGBA path (`maxChannelDiff = 0`) when alpha is forced to 1. **[measured]**
7. **Guest GPU support already exists upstream, in two different forms, and
   both are real but limited.** Unkernel ships virglrenderer 1.3.0 compiled to
   wasm drawing on WebGL2 (GL 2.1 / GLES 3.0; license GPL-2.0-or-later) and a
   Vulkan ICD ("kwvk", API version 1.2 reported, subset implemented) translating
   SPIR-V to WGSL with Naga on WebGPU, frames returned by readback. WebMachine
   wires the GL path now (`gl`/`gpu`; see `docs/guest-gl.md`: Debian + Mesa,
   `eglinfo` renderer `virgl (...)`, GLES 3.0, a 64×64 frame read back) and
   still passes no `vk`. **[code]**
8. **v64’s VMware SVGA → WebGPU path is more than a README claim, but it is not
   a D3D product yet.** The device, levels and GX/virgl/Venus executors exist and
   are documented with explicit deviations; 3D scanout is readback unless its
   graphics-proxy compositor is used; and v64’s own D3D review (2026-10-29,
   status 2026-11-14) lists rejected pipelines, MSAA that never resolves, and a
   black-screen GTA SA case. Windows 8.1 x64 D3D9–11 remains a claim this
   repository has not reproduced. **[docs]** **[claim]**
9. **DXVK/VKD3D are not a browser plan.** VKD3D-Proton hard-requires Vulkan 1.3,
   descriptor indexing with 1,000,000 UpdateAfterBind descriptors,
   `samplerMirrorClampToEdge`, `shaderDrawParameters`, `VK_EXT_robustness2` and
   `VK_KHR_push_descriptor`. A browser exposes WebGPU, not Vulkan. Unkernel’s
   kwvk reports 1.2 and implements a subset; v64’s Venus is Vulkan 1.1.
   **[code]** **[docs]**
10. **Recommended order:** (a) WebGPU presentation of the Unkernel framebuffer
    with a byte-exact test; (b) wire Unkernel’s existing `gl`/`gpu`/`vk` and
    composite its outputs in one WebGPU pass; (c) v64 SVGA/WebGPU with Linux GL
    acceptance; (d) Windows 8.1 x64 D3D gate. Reuse wgpu/Naga/virglrenderer;
    write no GPU emulation.

---

## 1. Evidence standard and host

Tags used below, as in `docs/research/x86-strategy.md`:

- **[measured]** — I ran it in this environment and quote the result.
- **[code]** — read directly from source, type definitions or headers.
- **[docs]** — upstream prose, specification or release note.
- **[claim]** — an upstream compatibility statement I did not reproduce.

Host for every measurement:

| Item | Value |
| --- | --- |
| CPU | 11th Gen Intel Core i5-11400F, 6 threads, 2.60 GHz |
| RAM | 15 GiB |
| GPU | none usable: `/dev/dri/card0` is `bochs-drm` (`1234:1111`) |
| OS | Ubuntu-class Linux VM |
| Browser | headless Chromium 159.0.8154.6 from Playwright 1.65.1 |
| WebGPU adapter | `google/swiftshader` (software Vulkan) |
| WebGL2 renderer | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)` |
| Date | 2026-11-28 |

The host is shared and not a benchmark machine. Software-WebGPU numbers measure
CPU copy/validation cost and software rasterisation, **not** GPU throughput. I
say “SwiftShader” wherever that applies. Firefox could not be launched here
(missing GTK system libraries, no sudo), so its row is documentation only — the
same validation gap already recorded in `STATUS.md`.

Artifacts examined:

| Artifact | Identity |
| --- | --- |
| WebMachine tree | `main` at `ebb8fe8` (2026-11-28) |
| Pinned Unkernel | `unkernel@0.2.0-261127-3b71fa5`; source `pithings/unkernel` `bc6e5ba6a06f6fd729a240d8774ec84c8e8dca66` |
| v64 | `speedyHKjournalist/v64` `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (2026-11-22) |
| VKD3D-Proton | `71cae091b06571e51446cf2a937f0b04c237c04d` (2026-11-25) |
| DXVK | `1011dd97474a1c8c2608f3466429e4df45b36b7c` (2026-11-26) |
| WebGPU spec | <https://www.w3.org/TR/webgpu/> |
| Implementation status | `gpuweb/gpuweb` wiki, edited 2026-10-02 |

Reproduction: the probes were throwaway scripts under `/tmp/opencode/`
(`webgpu-bench.mjs`, `wm-webgpu-path.mjs`, `wm-webgpu-verify.mjs`,
`browser-caps.mjs`, `headless-present-flags.mjs`, `offscreen-present.mjs`). Their
flag sets and assertions are reproduced in §6; they are not committed, and the
first task of the next experiment is to commit equivalents under `tests/bench/`
and `scripts/`.

---

## 2. WebGPU capability matrix, 2026

### 2.1 Browsers and platforms (documentation)

| Engine | Platform | Default availability | Notes |
| --- | --- | --- | --- |
| Chromium 113+ | Windows x86/x64, macOS, ChromeOS | yes | D3D12 / Metal / Vulkan underneath |
| Chromium 121+ | Android 12+ | yes | Qualcomm/ARM; Imagination from 139; Samsung Xclipse TBD |
| Chromium 144+ | Linux, Intel Gen12+ | yes | WebGPU on Vulkan while the rest of Chromium stays on GL |
| Chromium 147+ | Linux, NVIDIA | yes | driver 535.183.01+, Wayland |
| Chromium | Linux, everything else | flag | `--enable-unsafe-webgpu` (+ `--ozone-platform=x11 --use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE` on older setups) |
| Chromium | Windows ARM64 | flag | `chrome://flags/#enable-unsafe-webgpu` |
| Firefox 141+ | Windows | yes | all contexts except service workers |
| Firefox 145 / 147 | macOS 26+ / all macOS, Apple silicon | yes | Intel Macs unsupported |
| Firefox | Linux | Nightly only | release/beta disabled; `gfx.webgpu.ignore-blocklist` on Beta/Nightly |
| Firefox | Android | no | disabled by default |
| Safari 26+ | macOS 26, iOS/iPadOS 26, visionOS 26 | yes | wgpu-based; caniuse still marks “partial” |

Sources: **[docs]** `gpuweb` wiki *Implementation Status* (2026-10-02),
MDN browser-compat-data `api/GPU.json`, caniuse `webgpu` (November 2026 data),
Chrome 144 release notes (Linux) and the wiki for Chrome 147 (NVIDIA). caniuse’s
desktop-Firefox row says “disabled by
default” because it is per-engine, not per-platform; MDN/BCD is the accurate
source for the platform split.

Consequences for WebMachine: WebGPU cannot be the only display path in 2026. A
2D/WebGL2 fallback is required for Linux without a Gen12+/NVIDIA GPU, Firefox on
Linux, and older Safari. This is exactly the “feature-detect and degrade
explicitly” rule in `ARCHITECTURE.md` §5.

### 2.2 What this host actually exposes (measured)

Chromium 159 headless, Linux VM, no hardware GPU:

| Probe | Default flags | `--enable-unsafe-webgpu` |
| --- | --- | --- |
| `navigator.gpu` present | yes | yes |
| `requestAdapter()` | **null** | SwiftShader adapter |
| `requestDevice()` | n/a | succeeds (≈1–2 ms) |
| WebGL2 | yes (ANGLE/SwiftShader) | yes |
| OffscreenCanvas WebGL2 + `transferToImageBitmap` | yes (green pixel readback) | yes |
| WebGPU compute (storage buffer + readback) | n/a | correct values (1, 31, 766) |
| WebGPU `writeTexture` / render to texture / readback | n/a | correct (clear 0.2/0.4/0.6 → 51/102/153/255) |
| WebGPU canvas `configure` + `getCurrentTexture` | n/a | device destroyed |
| WebGPU canvas with SwiftShader-Vulkan flag set | n/a | no device loss, composited canvas reads **blank** |
| WebGPU `OffscreenCanvas` swapchain | n/a | **works**, red pixel reads back |
| `copyTextureToBuffer` of a page swapchain texture | n/a | works (green pixel) |
| `timestamp-query` in device features | n/a | yes when requested |
| `getPreferredCanvasFormat()` | n/a | `rgba8unorm` on this host (not `bgra8unorm`) |

Requesting every adapter feature and every adapter limit (the pattern Unkernel’s
Vulkan host uses) also succeeded here (`allFeaturesDevice: ok`,
`allLimitsDevice: ok`); on an adapter that lacks a feature, that pattern fails
and must be replaced by “request what you use”, as v64’s `webgpu_host.js` does.

Shader compile / pipeline / mapping:

| Probe | Result |
| --- | --- |
| `createRenderPipelineAsync`, trivial pipeline, 20 samples | median **1.9–2.6 ms**, max **2.8–5.9 ms** |
| first pipeline in a process | **6.4 ms** |
| `getCompilationInfo()` | available, 0 messages for valid WGSL |
| `mapAsync(MAP_WRITE)` + fill + `onSubmittedWorkDone`, 8 MB | **1.845 ms** round trip |
| `copyBufferToTexture` with `bytesPerRow = 3200` (800×600) | rejected: “not a multiple of 256” |
| `writeTexture` with `bytesPerRow = 3200` | **accepted** |
| 8192×8192 `rgba8unorm` allocate + clear + 1-row readback | works (`maxTextureDimension2D` = 8192) |
| two `writeTimestamp`s resolved | 695 ns delta |

Limits: `adapter.limits` reports the best the adapter supports; `device.limits`
reports what was granted and stays at the specification defaults unless
`requiredLimits` asks for more. Measured on SwiftShader:

| Limit | Device default (spec) | SwiftShader adapter best |
| --- | ---: | ---: |
| `maxTextureDimension2D` | 8192 | 8192 |
| `maxBufferSize` | 256 MiB | 1 GiB |
| `maxStorageBufferBindingSize` | 128 MiB | 1 GiB |
| `maxComputeWorkgroupStorageSize` | 16 KiB | 32 KiB |
| `maxComputeInvocationsPerWorkgroup` | 256 | 256 |
| `maxColorAttachmentBytesPerSample` | 32 | 128 |
| `maxBindGroups` / `maxSampledTexturesPerStage` | 4 / 16 | 4 / 16 |

Adapter features observed (21): `core-features-and-limits`, `timestamp-query`,
`subgroups`, `subgroup-size-control`, `float32-filterable`,
`float32-blendable`, `depth-clip-control`, `clip-distances`,
`depth32float-stencil8`, `bgra8unorm-storage`, `rg11b10ufloat-renderable`,
`indirect-first-instance`, `texture-component-swizzle`,
`texture-compression-{bc,bc-sliced-3d,astc,astc-sliced-3d,etc2,unaligned}`,
`chromium-experimental-{sampling-resource-table,timestamp-query-inside-passes}`.
Notably **absent**: `dual-source-blending` (which v64’s `DEFAULT_FEATURES`
asks for) and `shader-f16`. A guest graphics stack must treat features as
optional, never as declared capability.

Timestamp caveat: Chrome quantises timestamps to **100 µs** by default, and
`timestamp-query` itself is experimental (requires `--enable-unsafe-webgpu`).
The 695 ns delta above is therefore unquantised implementation behaviour, not a
promise. **[docs]** Chrome 120 release notes.

Limits caveat: numbers from a software adapter are not a model of a discrete
GPU. Firefox (wgpu) and Safari (wgpu-based) will report different maxima and
different optional features; measuring them is an open task, not an assumption.

### 2.3 Headless Playwright support (tested)

| Configuration | Adapter | Compute/texture | Page canvas | OffscreenCanvas |
| --- | --- | --- | --- | --- |
| default headless | none | — | — | — |
| `--enable-unsafe-webgpu` | SwiftShader | works | device destroyed at `getCurrentTexture()` | device destroyed |
| `--enable-unsafe-webgpu --use-angle=swiftshader --enable-unsafe-swiftshader --use-vulkan=swiftshader --enable-features=Vulkan` | SwiftShader | works | device survives; canvas capture blank | **works, readable** |
| `--use-angle=vulkan --disable-vulkan-surface …` | SwiftShader | works | device destroyed | — |
| headed (Wayland session via `gui`) + SwiftShader | SwiftShader | works | capture blank | — |
| Firefox | — | — | — | — (cannot launch: missing GTK libs) |

This is consistent with two independent upstream reports: Chromium issue
575926500 (“Headless Linux WebGPU canvas drops native instance while SwiftShader
offscreen readback works”, 2026-10-20) and luma.gl #2874 (headless WebGPU canvas
renders but captures blank; `xvfb-run` + `--enable-gpu` + Vulkan compositing
fixes capture on CI). **[docs]**

Test-strategy consequence: a browser test for the WebGPU presenter must assert
pixels via `copyTextureToBuffer` of the **swapchain texture** (verified here) or
via an `OffscreenCanvas` swapchain, and must not depend on `page.screenshot()` of
a WebGPU canvas in headless Linux. A headed GPU runner is needed for the
composited-pixel test. This should be encoded in the test, not discovered by a
red CI.

---

## 3. The WebMachine display path

### 3.1 The contract that already exists [code]

Unkernel’s `kwfb` device exposes `/dev/fb0` as one linear range in the kernel’s
wasm memory (`js/core/display.ts`, header comment): pixels are `XRGB8888`
(DRM fourcc `0x34325258`, little-endian B,G,R,X), `stride = width * 4`, and the
host reads them **in place** while the kernel is suspended. A second source
(virtio-gpu scanout) can take the display over; its pixels may not be in this
thread’s memory, in which case the GL host reads them back.

- `DisplayHost.readRGBA(out?)` allocates a `Uint8ClampedArray` (unless `out` is
  given), converts BGRX→RGBA per pixel and forces alpha 255.
- Worker mode has a second copy stage: the worker sends `frame` messages with a
  transferable `ArrayBuffer`, reusing a buffer (`frame-buffer` adoption) and
  stripping stride padding when `stride !== width * 4`.
- WebMachine’s SDK exposes `frame(out?)` / `readFrame(out?)` and
  `MachineFrame = { width, height, data: Uint8ClampedArray }`
  (`packages/core/src/machine.ts`), so buffer reuse is already possible — the
  demo just does not use it.

### 3.2 The loop the demo runs [code]

`apps/web/src/main.ts`, `renderDisplay()`:

```ts
const frame = machine.frame();                 // swizzle + allocate 1.2 MB at 640x480
canvas.width = frame.width; canvas.height = frame.height;   // on mode change
canvasContext.putImageData(
  new ImageData(frame.data as Uint8ClampedArray<ArrayBuffer>, frame.width, frame.height), 0, 0);
```

`canvasContext` is a 2D context created once; the guest mode is requested as
`{ width: 640, height: 480 }`. The canvas backing store is set to the guest mode
and CSS scales it, which is why the browser’s bilinear upscale is part of the
current picture.

Measured with `glimmer` running (300 frames in 5 s, 60 fps held):

| Metric | Value |
| --- | --- |
| rAF callback total | 1.2 ms median, 1.6 ms p95, 3.0 ms max |
| `putImageData` in the loop | 0.16 ms median |
| `machine.frame()` (swizzle + allocate) | 0.93–0.98 ms median (two runs) |
| `machine.frame(reusedBuffer)` | **0.635 ms** median (separate 100-sample run) |
| `new ImageData(...)` | below timer resolution (~0.005 ms) |

So at 640×480 the loop spends ~7 % of a 16.7 ms budget and is not a problem.
Two facts matter for Phase 3: the cost is dominated by the CPU swizzle and the
allocation, and it scales with pixels, not with the display size. At 1080p the
swizzle alone is 5.7 ms — a third of a 60 fps budget before anything is drawn.

### 3.3 Copy-cost matrix (measured, SwiftShader)

Medians of 10–20 iterations, two independent runs shown as a range; MiB are RGBA8
frame sizes.

| Operation | 640×480 (1.17 MiB) | 1024×768 (3.0 MiB) | 1920×1080 (7.91 MiB) |
| --- | ---: | ---: | ---: |
| BGRA→RGBA swizzle (Unkernel `readRGBA` loop, X ignored) | 0.37–0.42 | 1.03–1.36 | 5.71–5.93 |
| plain byte copy (`set`) | 0.38–0.55 | 1.14–1.49 | 3.28–3.81 |
| `new ImageData` + `putImageData` | 0.50–0.70 | 1.40–2.10 | 4.0–5.2 |
| `putImageData` with a reused `ImageData` | 0.10 | 0.10–0.20 | 0.60–1.70 |
| `queue.writeTexture` + `onSubmittedWorkDone` | 0.80–1.50 | 3.0–3.7 | 4.8–7.1 |
| `copyTextureToBuffer` + `mapAsync` | 1.7–3.1 | 1.5–3.5 | 2.15–3.6 |
| compute fill to storage texture + 1-row readback | 2.2–5.4 | 5.5–8.1 | 11.1–22.9 |

Sustained present path (upload + full-screen draw, 240 frames back to back,
then one `onSubmittedWorkDone`) on SwiftShader:

| Size | Submit median | Sustained |
| --- | ---: | ---: |
| 640×480 | 0.60 ms | **511 fps** (1.96 ms/frame) |
| 1024×768 | 3.6 ms | **240 fps** (4.16 ms/frame) |
| 1920×1080 | 2.4 ms | **79 fps** (12.6 ms/frame) |

Interpretation: even in software, one upload + one full-screen draw per frame
sustains 60 fps at 1080p. The upload path is not what will limit a real GPU;
the CPU-side conversion and any readback are.

[estimate] On a real GPU the upload is a DMA of the same bytes: at a conservative
5–10 GB/s effective upload bandwidth, 1.2 / 3.1 / 8.3 MB costs 0.12–0.25 /
0.31–0.63 / 0.83–1.66 ms, and the draw is microseconds. The software numbers are
therefore an upper bound on the presenter, not a forecast. Readback (guest GL or
Vulkan presentation) is the opposite: a GPU→CPU→GPU round trip that costs
milliseconds and should be designed out, not optimised.

### 3.4 Live comparison: three present paths (measured)

`glimmer` at 640×480, 120 frames per path, three runs, medians:

| Path | Runs (ms) | Median | p95 (one run) |
| --- | --- | ---: | ---: |
| A. current: `machine.frame()` + `new ImageData` + `putImageData` | 1.08 / 1.24 / 1.45 | **1.24 ms** | 1.5–2.5 |
| B. `writeTexture` from a view over wasm memory → `bgra8unorm` → full-screen draw into an offscreen target | 0.59 / 0.63 / 1.29 | **0.63 ms** | 3.3 |
| C. 3-slot mapped ring: `mapAsync` → `set()` → `copyBufferToTexture` → draw | 1.83 / 2.00 / 2.63 | **2.00 ms** | 8.2 |

Path B is the recommended shape. Path C loses because `mapAsync` is a promise
round trip and because the buffer cannot be reused until the GPU is done with
it; the ring only removes the allocation, not the synchronisation. It also hits
the 256-byte row-alignment rule at widths that are not multiples of 64.

Path B is also exact: uploading the guest’s BGRX bytes as `bgra8unorm` and
sampling with `textureLoad`, then writing `vec4f(rgb, 1.0)`, reproduced
`machine.frame()` **byte for byte** at 640×480 (`maxChannelDiff = 0`,
`channelsDifferent = 0`). Without forcing alpha, only the 307,200 alpha bytes
differ (X = 0 vs 255) — a real bug that a naive port would ship.

### 3.5 What “zero copy” can and cannot mean

- **Cannot:** WebGPU has no way to import a `WebAssembly.Memory` or a
  `SharedArrayBuffer` as a `GPUBuffer`/`GPUTexture`. `queue.writeTexture` takes a
  CPU-visible view and Dawn copies it into its staging memory. Any design that
  claims “zero copy” end to end is wrong.
- **Can:** eliminate the JS allocation, the per-pixel swizzle, the `ImageData`
  wrapper, the canvas backing-store resize, and (in worker mode) the
  `postMessage` frame copy. The remaining cost is one `memcpy`-class upload.
- **`SharedArrayBuffer`:** useful only if the kernel runs in a worker with
  `worker: true` and cross-origin isolation; then the presenter (also a worker)
  reads the framebuffer through shared memory with no transfer. The measured
  benefit here is the removal of the worker `frame` message and its buffer
  adoption, not a GPU-side copy.
- **`GPUBuffer.mapAsync`:** a per-frame `mapAsync` is a stall; a persistent
  mapped ring is illegal while the GPU reads the buffer, and re-mapping costs a
  round trip (2.0 ms measured). `mapSync` (Chrome 145, workers only,
  `--enable-features=WebGPUMapSyncOnWorkers`) removes the promise but is
  experimental and non-standard. Do not build on it.
- **`copyExternalImageToTexture`:** useful for guest GL output (`ImageBitmap`
  from virgl’s WebGL2 canvas) — a GPU-side copy, no readback — not for the 2D
  framebuffer, where it would first require an RGBA `ImageData` (i.e. the
  swizzle again).

### 3.6 Design: `FrameView` + `WebGpuPresenter`

Two small additions, in this order.

**(1) A view API that does not copy or swizzle** (`packages/core`):

```ts
export interface FrameView {
  width: number; height: number; stride: number;
  format: "xrgb8888";            // DRM fourcc 0x34325258, bytes B,G,R,X
  data: Uint8Array;              // live view over kernel memory; valid until the kernel runs
  modeSeq: number;               // increments on attach/detach and mode change, not on every pixel write
}
// null when nothing draws; throws/no-ops in worker mode without shared memory
machine.frameView(): FrameView | null;
```

Rules: the view is only valid while the kernel is suspended (same rule Unkernel
documents for `pixels()`), so the presenter must upload inside the same rAF turn
and must not retain it. It cannot tell whether the guest changed a pixel, so the
inline path uploads every frame; damage tracking belongs to the worker ring
(below). In worker mode with a `SharedArrayBuffer` the view is over the shared
heap; without one, fall back to `frame()`.

Immediate one-line win meanwhile: `machine.frame(reused)` in `renderDisplay` —
0.635 ms vs 0.98 ms measured, no API change.

**(2) A presenter** (`apps/web/src/present-webgpu.ts`, later moved into the SDK):

```ts
export class WebGpuPresenter {
  static async create(canvas: HTMLCanvasElement): Promise<WebGpuPresenter | null>;
  resize(width: number, height: number): void;       // guest mode
  present(view: FrameView): void;                    // one upload + one draw
  readonly stats: { uploadMs: number; drawMs: number; frames: number; dropped: number };
  destroy(): void;
}
```

Implementation notes, each backed by a measurement or a spec rule:

- `format: navigator.gpu.getPreferredCanvasFormat()` (measured `rgba8unorm`
  here, commonly `bgra8unorm`), `alphaMode: "opaque"`,
  `usage: RENDER_ATTACHMENT | COPY_SRC` (COPY_SRC so tests can read the
  swapchain texture back).
- One `bgra8unorm` source texture per guest mode with
  `COPY_DST | TEXTURE_BINDING`; recreate on mode change; never per frame.
- Upload `queue.writeTexture({texture}, view.data, {bytesPerRow: view.stride,
  rowsPerImage: view.height}, {width, height})`. No 256-byte alignment
  requirement (verified with an 800×600, 3200-byte stride); no CPU swizzle.
- Draw a full-screen triangle with `textureLoad` (nearest, no sampler) and a
  `uniform` carrying scale/offset for letterboxing and pixel-aspect. Keep the
  canvas backing store at the element’s device-pixel size instead of resizing it
  to the guest mode; the browser no longer does the scaling, the shader does.
- Never call `mapAsync`, `onSubmittedWorkDone` or `readPixels` in the frame loop.
  Queue depth is handled by the browser; measure `dropped` via a frame counter.
- Fallback: if `requestAdapter()` returns null, or `configure`/`getCurrentTexture`
  throws, dispose and let `renderDisplay()` keep using the 2D path. Log once.
  (The headless device-destroy case is exactly this fallback.)
- Capability reporting: only report `webgpu: true` after a successful first
  `present()`, not after `requestAdapter()`.

WGSL sketch (the shader verified byte-exact above, plus a scale/offset uniform):

```wgsl
struct Scale { scale: vec2f, offset: vec2f };   // 16-byte aligned
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> s: Scale;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // pos.xy is in target pixels; map to source texels (nearest, no sampler)
  let uv = (pos.xy - s.offset) * s.scale;
  let dim = vec2i(textureDimensions(src));
  let texel = clamp(vec2i(uv), vec2i(0), dim - vec2i(1));
  let c = textureLoad(src, texel, 0);
  return vec4f(c.rgb, 1.0);        // guest X byte is not alpha
}
```

For a smoother downscale, replace `textureLoad` with a `textureSampleLevel` and a
`magFilter: "nearest", minFilter: "linear"` sampler; for pixel-art guests keep
nearest. Shader compilation is a one-time cost per mode/pipeline; create it with
`createRenderPipelineAsync` and cache it. Guest workloads with many pipelines
need a keyed cache (`shader module + pipeline descriptor`), because pipeline
creation is the expensive part (2–6 ms for a trivial pipeline on SwiftShader;
real drivers can be worse).

**(3) Rust/WASM frame ring — only for worker/SMP mode**

The inline presenter above needs no Rust. A ring is justified when the kernel
runs in a worker and the presenter must not block it. Put the ring in a
`SharedArrayBuffer` owned by a small `no_std` wasm module so the producer can do
damage tracking and an optional SIMD swizzle without a JS loop:

```
crates/wm-frame/
  Cargo.toml        # crate-type = ["cdylib"]; wasm32-unknown-unknown; +simd128
  src/lib.rs        # ring header, publish/acquire/release, damage rects
```

```rust
// crate: edition 2024, no_std, 3 slots; header 64 B (cache-line aligned)
#[repr(C)]
struct Header { seq: u32, write: u32, read: u32, width: u32, height: u32,
                stride: u32, format: u32, damage: [u32; 8] }

#[unsafe(no_mangle)] pub extern "C" fn wm_frame_init(w: u32, h: u32, slots: u32) -> *mut u8;
#[unsafe(no_mangle)] pub extern "C" fn wm_frame_publish(src: *const u8, w: u32, h: u32,
                                                        stride: u32, damage_only: u32) -> u32;
#[unsafe(no_mangle)] pub extern "C" fn wm_frame_acquire() -> *const u8;   // newest complete slot
#[unsafe(no_mangle)] pub extern "C" fn wm_frame_release(seq: u32);
```

- `publish` compares 16×16 block hashes against the previous frame (a few SIMD
  ops per block) and returns a damage rect; static guest screens then cost
  almost nothing because the consumer can skip the upload when `seq` did not
  change. This matters for terminals and IDLE desktops, not for `glimmer`.
- Publication is `AtomicU32::store(seq, Release)`; acquisition is
  `load(Acquire)`. The producer overwrites the oldest slot when the consumer is
  two frames behind, so a slow consumer drops frames instead of tearing.
- Consumer (TS): `const view = ring.acquire(); if (view.seq !== last) { writeTexture(view); draw(); }`.
- Do **not** put `mapAsync` on this path. `writeTexture` from the shared view is
  the fast route (measured).

### 3.7 Acceptance and benchmark for (a)

- Unit (Node, no browser): `packages/core/test/frame-view.test.ts` — the view’s
  bytes equal `frame()`’s after BGRA→RGBA conversion; `frameView()` returns null
  when nothing draws; stride handling for a padded mode.
- Browser, headless: `tests/browser/display-webgpu.spec.ts` — boot Alpine, run
  `glimmer`, assert the presenter reports active; render one frame, then
  `copyTextureToBuffer` the swapchain texture and compare with
  `machine.frame()`: `maxChannelDiff === 0`. (This exact assertion passed in the
  probe; the page-canvas screenshot is skipped headless, see §2.3.)
- Browser, headed GPU job: screenshot the canvas and compare against the 2D
  path with a tolerance (≤ 1 LSB) to prove the compositor path, not just the
  swapchain texture.
- Fallback: a test that runs with no adapter (default headless) and asserts the
  2D path still renders.
- Benchmark: `tests/bench/display.mjs` — 600 frames of `glimmer`, report median
  and p95 of the rAF callback, upload time, sustained fps, and bytes per frame;
  write `bench/results/<ts>-display-webgpu.json`. Pass: median ≤ 1.0 ms and
  ≥ 58 fps at 640×480 on the CI host; no regression of the 2D path.

---

## 4. Guest graphics: what is real in 2026

### 4.1 Unkernel virgl → WebGL2 (real, integrated upstream; wired opt-in here)

> Status update 2026-11-28: the wiring and the first reproduction exist.
> `MachineSpec.gl/gpu` forward to Unkernel, `machine.gl` reports the renderer,
> and `docs/guest-gl.md` records Debian 13.7 + Mesa 25.0.7 with `eglinfo`
> renderer `virgl (...)`/GLES 3.0 and a 64×64 drawn frame read back
> (`nonzero=4096`). `pnpm test:gl` is the optional gate. Presentation without
> readback, `gpu: true`/KMS scanout and performance data remain open.

**[docs]**/**[code]** Unkernel ships virglrenderer **1.3.0** compiled with
Emscripten to `virgl.wasm` (487 KB) plus `virgl.mjs`, drawing on one
`OffscreenCanvas.getContext("webgl2")` context. The guest’s Mesa virgl/virpipe
driver is bridged by `kwbox vtest` over vsock to a page-side vtest server
(protocol version 3, virglrenderer 1.3.0’s dialect); the guest gets a virtio-gpu
device with 3D when `gpu: true`, and `vm.gl.gpu.drawFrame(ctx)` draws the
scanout’s latest frame with `ctx.drawImage(bitmap, 0, 0)` — i.e. a
WebGL2→`ImageBitmap`→2D canvas blit, **no readback** per frame. `frame()` reads
the texture back through the renderer (`gpu.read`) and is documented “for
screenshots, not every frame”.

Measured locally, WebGL2 works in headless Chromium and on this host reports
ANGLE/SwiftShader with `MAX_TEXTURE_SIZE = 8192`, and
`texSubImage2D` of a 1080p RGBA buffer costs 1.5–5.0 ms (software). The GL
claims (GL 2.1, GLES 3.0, `eglinfo`) are now reproduced in `docs/guest-gl.md`;
`glmark2` throughput is still not measured (its X11 flavor needs a display and
the DRM flavor needs the not-yet-exercised `gpu` path).

Limits that matter: WebGL2 has no compute shaders, no GL 4.x, no transform
feedback in the WebGPU sense, and the wasm renderer translates every GL call.
So Linux OpenGL support through this path is “GL 2.1/GLES 3.0 class”, enough for
desktop compositors, `kmscube`, older games and 2D toolkits, not for anything
requiring GL 3.3+ features or compute.

License: the `virgl.wasm`/`virgl.mjs` module is distributed **GPL-2.0-or-later**
(virglrenderer itself MIT/Mesa-derived, Emscripten runtime MIT, musl MIT,
compiler-rt Apache-2.0). WebMachine already records this in
`THIRD_PARTY_NOTICES.md`; enabling the path keeps that obligation.

### 4.2 Unkernel kwvk Vulkan → WebGPU (real, subset, readback presentation)

**[docs]**/**[code]** A guest Vulkan ICD (`libvulkan_kw.so`) sends each Vulkan
call over vsock to the page, where `VkHost` implements it on a WebGPU
`GPUDevice`, translating SPIR-V to WGSL with Naga (`kwvk-naga.wasm`, 1.4 MB).
Design and wire format: `vk/PROTOCOL.md`. Facts that matter:

- The ICD reports `apiVersion = 1.2` and one queue family; `PROTOCOL.md` calls
  the implemented surface a “Vulkan 1.0 subset” with later amendments adding
  1.1/1.2 entrypoints. API version ≠ feature coverage.
- Presentation is readback: `{"op":"present","readback":1}` returns the image’s
  level 0 as tightly packed rows; the ICD copies into `wl_shm`/X. README: “frames
  come back by readback”. No dma-buf, no zero-copy WSI.
- Descriptor arrays are unsupported; push constants become a UBO; geometry and
  tessellation do not exist in WebGPU and are not emulated here; doubles and
  other optional features are whatever the SPIR-V→WGSL translation supports.
- The host requests the adapter’s optional features and “best” limits
  (`vkDeviceDescriptor(adapter)`), which is the correct pattern and the opposite
  of declaring guest capabilities from the adapter.

This is enough for `vkcube`, `vkmark`, SDL GPU and GTK4’s Vulkan renderer
(upstream **[docs]**), and nowhere near DXVK/VKD3D (see §4.5).

### 4.3 v64 VMware SVGA / virtio-gpu → WebGPU

**[docs]**/**[code]** `docs/gpu-devices.md` describes the implemented devices,
not a plan:

- `graphics_adapter: "vmware_svga"` (PCI `15AD:0405`) and `"virtio_gpu"`
  (`1AF4:1050`) as plugins; the 3D work runs on WebGPU via `libv86-webgpu.js`.
- Frozen “levels” per adapter (3D levels include `vgpu9`, `gb9`, `dx10`,
  `dx10.1`, `dx11`, `dx11-full`; `virgl`, `virgl43`, `virgl43-hostmem`,
  `venus`, `gfxstream`), so a guest sees a consistent device across browsers and
  snapshots.
- Windows 8.1 x64: VMware Tools 13.1.5 WDDM driver → D3D9 (3DMark06), D3D10/10.1/11
  up to FL11_0 with 4×/8× MSAA implemented as **supersampling**, DWM composition
  (upstream claim; not reproduced here, and see the D3D review below).
- Linux x86_64: `vmwgfx` + Mesa svga → GL 4.3/GLES 3.1; virtio-gpu virgl → GL
  4.3/GLES 3.1; Venus → Vulkan 1.1.
- `webgpu_host.js` owns one device and one canvas for D3D9, DDraw and GL, asks
  for a `DEFAULT_FEATURES` list if the adapter has them, and raises
  `RAISED_LIMITS` to the adapter’s values.
- **Scanout is the weak point:** deviation **G-31** says 3D results reach the
  screen “by readback into the device’s picture … one readback per present”
  unless the graphics-proxy compositor is used, and then only without a cursor
  and with a single display.

Its own D3D review (`docs/d3d-webgpu-review.md`, baseline v86 `e92fd4f0`,
2026-10-29, status 2026-11-14) is the most useful honesty in the tree: no
`pushErrorScope`/`uncapturederror` at the host, rejected pipelines cached
forever, at least 9 pipeline/channel constructs that real WebGPU rejects,
4× MSAA never resolves (black screen), `Clear` ignoring the viewport, wrong
XYZRHW semantics, SM2/3 predicate registers inert, and a real-GPU pixel page
finding bugs that the Node tests missed. It also reports that the six-version
3DMark acceptance is still open and that performance work is paused.

So: the **devices and translation layers are real**; the **D3D compatibility
claim is not verified** and its own review contradicts a “works” reading. The
Windows 8.1 preset marks `verified: true` in `src/app/guest_presets.js` on the
basis of `tests/x64/windows_boot.mjs` — a boot/desktop gate, not a game or
correctness gate.

### 4.4 wgpu / Naga reuse

Both real stacks already reuse translation rather than writing emulation:
Unkernel uses Naga for SPIR-V→WGSL; v64 uses `vx_naga.wasm` for its Venus/GX
executors and translates TGSI and D3D shader models itself. WebMachine should
do the same: any future shader path should emit WGSL and let Naga/Tint/Dawn
validate it. Do **not** write a WGSL generator from scratch when a
SPIR-V→WGSL or GLSL→WGSL translator exists.

Caveat: translation is not compatibility. Naga refuses constructs WebGPU lacks
(geometry/tessellation stages, some atomics, doubles); those need emulation
(compute prepass, supersampling, f32) with documented deviations, as v64 does.

### 4.5 DXVK / VKD3D-Proton constraints

**[code]** VKD3D-Proton’s README requires Vulkan 1.3, descriptor indexing with
1,000,000 UpdateAfterBind descriptors of every type except uniform buffer,
`samplerMirrorClampToEdge`, `shaderDrawParameters`, `VK_EXT_robustness2`,
`VK_KHR_push_descriptor`, and recommends `VK_EXT_image_view_min_lod`,
`VK_EXT_mutable_descriptor_type`, `VK_EXT_descriptor_buffer`. DXVK needs a modern
Vulkan driver (its README defers to the driver-support wiki; Hangover states
Vulkan 1.3 plus features explicitly, quoted in `docs/research/x86-strategy.md`
§9.2).

A page script has no Vulkan. Even the best browser-side Vulkan is a *translation
of Vulkan to WebGPU*, which cannot supply Vulkan 1.3 descriptor indexing,
robustness2 or push descriptors, because WebGPU has no equivalent. Therefore:

- “Wine + DXVK in the browser” is not a plan; it needs a Vulkan 1.3 driver.
- The credible Windows shape is the opposite direction: a guest WDDM driver
  translating D3D to a paravirtual command stream, executed on WebGPU (v64’s
  SVGA/GX path, Aero’s unbuilt AeroGPU design).
- D3D12/VKD3D in a browser is out of scope until a WebGPU feature set exists that
  can back it; do not schedule it.

### 4.6 What is missing, per target

| Target | Have today | Missing |
| --- | --- | --- |
| Linux 2D (framebuffer) | `/dev/fb0` + canvas 2D, 60 fps at 640×480 | WebGPU present, damage tracking, scaling in the compositor, no-copy view |
| Linux OpenGL 2.1/GLES 3.0 | Unkernel virgl→WebGL2, wired opt-in (`gl`), `machine.gl`, `pnpm test:gl` | presentation without readback, `gpu`/KMS scanout exercised, performance data |
| Linux OpenGL 3.3–4.3 | v64 virgl43/GX on WebGPU (x86 guest only) | an aarch64 equivalent; WebGL2 caps make GL 4.x impossible in Unkernel; compute/SSBO gaps |
| Linux Vulkan | Unkernel kwvk (subset), v64 Venus 1.1 | Vulkan 1.3-class features, descriptor arrays, zero-copy WSI, DXVK-class coverage |
| Windows D3D9 | v64 D9WG via SVGA (claim) | independent reproduction, correctness gate, perf numbers |
| Windows D3D10/11 | v64 GX/`dx11` levels (claim) | same, plus MSAA resolve correctness and FL11_0 verification |
| Windows D3D12 / DX12 games | nothing | a WebGPU that can back descriptor heaps; not scheduled |

---

## 5. Staged plan

Effort is engineering time for one person who knows this tree; it is an
estimate, not a measurement. Each stage has a gate that can fail.

### (a) WebGPU presentation of the Unkernel framebuffer — 1.5–2.5 weeks

Deliverable: `FrameView` in `packages/core`, `WebGpuPresenter` in the demo,
capability reporting that only claims WebGPU after a successful present, 2D
fallback, tests and a benchmark.

Acceptance test:
- `tests/browser/display-webgpu.spec.ts` — `glimmer` runs; presenter active;
  swapchain readback equals `machine.frame()` byte for byte
  (`maxChannelDiff === 0`); 300 frames in 5 s.
- fallback test with default headless flags (no adapter) still renders.

Benchmark metric: median/p95 rAF callback, upload time, sustained fps at
640×480 and 1280×720; committed JSON. Target: median ≤ 1.0 ms, ≥ 58 fps at
640×480 (current path measured 1.24 ms / 60 fps).

Dependencies: none beyond the pinned Unkernel; `frameView()` needs the raw
kernel handle (`machine.kernel.kernel.memory` / `display.addr`) which exists
today as an escape hatch.

Risks: `frameView` aliasing (the guest can write while the presenter uploads —
must upload within the rAF turn); canvas format differences
(`rgba8unorm` vs `bgra8unorm`); headless cannot verify the compositor; device
loss on low-end/blocklisted GPUs (must fall back, not throw). Mitigation: the
swapchain-readback test, plus a headed GPU CI job for the composited test.

### (b) Guest 2D/GL acceleration — 3–4 weeks

Deliverable: `MachineSpec.gl/gpu/vk` wired to Unkernel options; `machine.gl`
and `machine.vk` status in `stats()`; one WebGPU compositor pass that layers
the 2D framebuffer texture, the virgl `ImageBitmap`
(`gl.gpu.image()`/`drawFrame`) and, when enabled, the Vulkan
`lastPresented` texture; correct capability strings (`framebuffer`, `gl`,
`vulkan`, each feature-detected).

Acceptance test:
- `tests/browser/gl.spec.ts` — Debian image, `gl: true`: `eglinfo -B -p gbm`
  reports a `virgl` renderer; `glmark2-es2` completes and its score is recorded;
  `gpu: true`: `kmscube` produces a non-blank frame (hash), and the loop is
  instrumented to prove `gl.gpu.frame()` (the readback call) is never used on the
  scanout path.
- `tests/browser/vk.spec.ts` — `vk: true`: `vulkaninfo --summary` deviceName
  contains `kwvk`; `vkcube` runs N frames; the present readback counter is
  recorded (expected > 0, documented as a limitation).

Benchmark: glmark2 score (browser vs native software Mesa), frame time at a
fixed scene, readback bytes/frame, WebGL2 context-loss rate over 10 minutes.

Dependencies: Debian distro image (`pnpm setup`-style), Mesa virpipe/venus in
the guest, GPL notice for `virgl.wasm`, COOP/COEP for workers.

Risks: GPL-2.0-or-later obligations; GL 2.1/GLES 3.0 ceiling in Unkernel;
WebGL2 context loss (Unkernel already has renewal logic); readback present for
Vulkan; `gl`/`gpu`/`vk` are “experimental” upstream.

### (c) v64 SVGA/WebGPU — 4–6 weeks

Deliverable: the v64 backend MVP (`backend: "v64"`, serial `exec`, canvas input,
stats) plus `graphics_adapter: "vmware_svga"` with the WebGPU renderer, and a
Linux GL acceptance path before any Windows work.

Acceptance test:
- `tests/x86/gpu-linux.spec.ts` — Alpine x86_64 + `graphics_adapter:
  "vmware_svga"`: `glxinfo -B` reports “v86 GX on WebGPU”, GL version ≥ 3.3;
  `kmscube`/`modetest` frame hash matches a reference; frame time recorded.
- `tests/x86/gpu-renderer.spec.ts` — run the renderer in headless Chrome over the
  WebSocket harness v64 already has (`tests/x64/gpu_remote_renderer.mjs`) and
  assert the device’s own picture, avoiding page-canvas capture in headless.

Benchmark: frames/s at 1280×720 for a fixed GL scene, readbacks per present
(G-31 predicts one unless the compositor path is used), and CPU time in the
renderer thread.

Dependencies: v64 backend MVP; v64 pinned build with `libv86-webgpu.js`;
WebGPU (not SwiftShader) on the test host for meaningful numbers.

Risks: young single-maintainer project; readback presentation; WebGPU feature
gaps (no dual-source blending, 1-px points/lines, f32 doubles, supersampled
MSAA); snapshot restrictions with GPU state; audit surface.

### (d) Windows D3D gate — 6–10 weeks, decisive

Deliverable: an independent reproduction of v64’s Windows 8.1 x64 + VMware SVGA
+ WebGPU path, with a correctness gate stricter than “the desktop appeared”.

Preconditions: legally obtained Windows 8.1 x64 image, VMware Tools 13.1.5
(license), test-signing, a WebGPU-capable host (not SwiftShader), and the D3D
pixel probes described in v64’s review.

Acceptance test (extends `docs/research/x86-strategy.md` §11.6):
- boot to desktop, screenshot non-black; boot time recorded;
- `PROBE64.EXE`/`PROBE32.EXE` pass; D3D11 adapter reports FL11_0;
- 3DMark06 completes; a small D3D11 sample runs; frame time recorded;
- v64’s 19-probe D3D pixel page passes (this is the gate that catches the
  review’s rejected pipelines, MSAA, `Clear`, XYZRHW bugs);
- 20-minute soak, no host error; 1/2/4-core boot; snapshot at desktop.

Benchmark: 3DMark06 score/frame time, probe pass count, readbacks/frame, CPU
time per frame. Pass/fail is per probe and per number, not per screenshot.

Risks: driver signing/EULA, Windows licensing, v64 correctness backlog, MSAA
emulation cost, no DX12/Vulkan 1.3 path, and a real chance the gate fails. If it
fails, keep v64 for Linux/legacy and treat modern Windows as research.

---

## 6. Concrete next experiment for this repository

Goal: prove the WebGPU presenter on live Unkernel frames, byte-exactly, and
measure the improvement — without any guest GPU stack.

Worktree and files:

```sh
git worktree add ../webmachine-gpu-present -b feat/webgpu-present
cd ../webmachine-gpu-present && pnpm install

# new:
#   packages/core/src/frame-view.ts        FrameView + frameView()
#   packages/core/test/frame-view.test.ts  unit tests (no browser)
#   apps/web/src/present-webgpu.ts         WebGpuPresenter + WGSL
#   tests/browser/display-webgpu.spec.ts   live glimmer, swapchain readback
#   tests/bench/display.mjs               measured JSON to bench/results/
#   scripts/probe-webgpu.mjs               capability/presentation probe
```

Minimal presenter skeleton (the parts that must not be gotten wrong):

```ts
const adapter = await navigator.gpu?.requestAdapter();
if (!adapter) return null;                       // 2D fallback
const device = await adapter.requestDevice();    // default limits are enough
const ctx = canvas.getContext("webgpu");
if (!ctx) return null;
ctx.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(),
                usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
                alphaMode: "opaque" });
// per guest mode: src = device.createTexture({ size:[w,h], format:"bgra8unorm",
//   usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
// per frame:
device.queue.writeTexture({ texture: src }, view.data,
  { bytesPerRow: view.stride, rowsPerImage: view.height },
  { width: view.width, height: view.height });
// one full-screen triangle, textureLoad, vec4f(rgb, 1.0)
```

Run it:

```sh
pnpm build && pnpm typecheck
pnpm exec playwright install chromium   # once
# capability + presentation probe, headless, deterministic:
node scripts/probe-webgpu.mjs \
  --args="--enable-unsafe-webgpu,--use-angle=swiftshader,--enable-unsafe-swiftshader,--use-vulkan=swiftshader,--enable-features=Vulkan"
# live guest benchmark (needs apps/web/public/distros/alpine.erofs):
pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port 4173 &
node tests/bench/display.mjs --frames=600 --mode=webgpu --out=bench/results/
pnpm test:browser -g "webgpu|framebuffer"
```

Pass criteria (all measured, no hardcoded host speed):

1. `maxChannelDiff === 0` between the swapchain readback and `machine.frame()`
   at 640×480. (This already passed in the throwaway probe.)
2. Median rAF callback ≤ 1.0 ms and ≥ 58 fps over 600 frames at 640×480, versus
   the recorded 2D baseline (1.24 ms median, 60 fps).
3. With no adapter (default headless flags) the demo still renders through 2D
   and reports `webgpu: false`; no unhandled rejection.
4. `frameView()` does not allocate per frame: measure with
   `performance.measureUserAgentSpecificMemory` or a heap delta over 600 frames;
   assert < 1 MB growth.
5. 1280×720 guest mode (a second `display` size) presents without resizing the
   canvas backing store per frame.

Why this is the right next step: it produces a real, measured result with no
guest GPU stack and no Windows image, it fixes the two things that will
otherwise be re-discovered during Phase 3 (the alpha byte and the headless
canvas trap), and it makes the later compositor (guest GL + Vulkan +
framebuffer in one pass) a matter of adding textures to an existing pipeline.

What not to do: do not start with a mapped-buffer ring (measured slower), do
not use `onSubmittedWorkDone` per frame, do not verify the presenter with
`page.screenshot()` in headless Linux, do not claim `virgl` in capabilities
before the option is wired, and do not treat SwiftShader numbers as GPU
performance.

---

## 7. Risks and open questions

| Risk | Impact | Mitigation |
| --- | --- | --- |
| WebGPU absent on many Linux/Firefox configurations | presenter never runs for some users | keep 2D path; feature-detect after a successful present; report honestly |
| Headless cannot capture WebGPU canvas | false-green or false-red CI | swapchain readback test; headed GPU job for compositing |
| No hardware WebGPU on this host | all numbers are software | record adapter in bench JSON; require a GPU runner for GPU claims |
| `frameView` aliasing/tearing | corrupted frames | upload within the rAF turn; optional seq/`Atomics` check; fall back to `frame()` |
| Guest GL/Vulkan readback presentation | ms-level latency, wasted bandwidth | prefer `drawImage`/`ImageBitmap`/`copyExternalImageToTexture`; count readbacks in stats |
| virgl.wasm GPL-2.0-or-later | distribution obligations | keep notices; decide product policy before enabling by default |
| v64 single maintainer and D3D correctness backlog | Windows gate fails late | pin SHA; run its gates; treat Windows as gated research; keep v86_64 fallback |
| Driver/EULA/Windows licensing | cannot ship images or drivers | user-supplied images; document provenance; no binaries in repo |
| WebGPU feature drift (timestamp, subgroups, compat mode) | guest stacks depend on optional features | request optional features, never declare them from the adapter; test with features stripped |

Open questions this report does not answer:

1. What do Firefox (wgpu) and Safari (wgpu) actually report for limits,
   features and canvas presentation on real hardware? Untested here.
2. Does the WebGPU presenter beat the 2D path on a *real* GPU at 1080p, and by
   how much? Needs a GPU runner; the software numbers only bound CPU cost.
3. Does Unkernel’s virgl path reach playable frame rates for a real GL workload
   in WebMachine (glmark2 score, frame time), and what does the GPL module cost
   in product terms?
4. Does v64’s Windows 8.1 D3D11 claim survive its own 19-probe page and a
   correctness gate, on hardware WebGPU?
5. Can a single WebGPU pass composite framebuffer + virgl `ImageBitmap` +
   kwvk `lastPresented` without a readback, and what does that cost per layer?

---

## Key facts

- WebGPU is default-on in Chrome/Edge (Windows/macOS/ChromeOS since 113; Linux
  Intel Gen12+ since 144, NVIDIA Wayland since 147), Firefox (Windows 141;
  Apple-silicon macOS 145/147) and Safari 26+; it is **not** default on Firefox
  Linux, Intel Macs, Firefox Android, old Safari, or Chromium Linux outside
  those GPUs.
- This host has no hardware WebGPU: `/dev/dri/card0` is `bochs-drm`; headless
  Chromium exposes an adapter only with `--enable-unsafe-webgpu`, and it is
  SwiftShader. WebGL2 works by default via ANGLE/SwiftShader.
- Headless WebGPU here: compute, textures, `writeTexture`, shader compilation,
  `mapAsync` and swapchain readback work; **page-canvas presentation does not**
  (device destroyed with plain flags, blank capture with the SwiftShader-Vulkan
  flags); `OffscreenCanvas` WebGPU presentation works. Chromium issue 575926500
  and luma.gl #2874 describe the same upstream limitation.
- Measured limits on SwiftShader: device defaults `maxTextureDimension2D` 8192,
  `maxBufferSize` 256 MiB, `maxStorageBufferBindingSize` 128 MiB,
  `maxComputeWorkgroupStorageSize` 16 KiB, `maxColorAttachmentBytesPerSample`
  32; adapter best 1 GiB / 1 GiB / 32 KiB / 128.
- Timestamp queries exist as an adapter feature and work when requested, but
  Chrome quantises them to 100 µs by default; measured delta 695 ns on this
  build. `mapSync` is Chrome-145 experimental, workers only.
- Current display path (`machine.frame()` + `new ImageData` + `putImageData`):
  **1.24 ms/frame median** at 640×480 with `glimmer`, 60 fps held; rAF total
  1.2 ms. `machine.frame(reusedBuffer)` alone drops it to 0.635 ms.
- Direct `writeTexture` from a view over the guest’s wasm memory into a
  `bgra8unorm` texture + full-screen draw: **0.63 ms/frame median**; byte-exact
  output (`maxChannelDiff = 0`) with alpha forced to 1.
- A 3-slot `mapAsync` ring + `copyBufferToTexture` is **slower** (2.00 ms) and
  needs 256-byte-aligned rows; `queue.writeTexture` accepts 800×600
  (`bytesPerRow = 3200`), the buffer path rejects it.
- CPU swizzle BGRX→RGBA costs 0.37–0.42 / 1.03–1.36 / 5.71–5.93 ms at
  640×480 / 1024×768 / 1920×1080; byte copy 0.38–0.55 / 1.14–1.49 /
  3.28–3.81 ms; `new ImageData` + `putImageData` 0.5–0.7 / 1.4–2.1 / 4.0–5.2 ms.
- The upload path sustains 511 / 240 / 79 fps at those sizes **in software**;
  at 1080p one upload + one draw still fits in a 60 fps budget on SwiftShader.
- Unkernel already ships real guest GPU paths: virglrenderer 1.3.0 → WebGL2
  (GL 2.1 / GLES 3.0, `drawFrame` via `ImageBitmap`, no readback; GPL-2.0+
  module) and kwvk Vulkan (API 1.2 reported, subset implemented; SPIR-V→WGSL
  via Naga; presentation by readback). WebMachine now wires the GL path
  (`gl`/`gpu`, reproduced in `docs/guest-gl.md`) and still does not wire
  Vulkan.
- v64 has real SVGA/virtio-gpu WebGPU devices with frozen capability levels and
  documented deviations, but 3D scanout is one readback per present unless its
  compositor path is used, and its own D3D review (2026-10-29) lists rejected
  pipelines, unresolved MSAA and a GTA SA black screen. Windows 8.1 x64
  D3D9–11 is a claim this repository has not reproduced.
- DXVK/VKD3D cannot be the browser plan: VKD3D-Proton requires Vulkan 1.3,
  1,000,000 UpdateAfterBind descriptors, `robustness2`, `push_descriptor`, and a
  browser exposes WebGPU, not Vulkan.

## Recommended next experiment

Build `machine.frameView()` + `WebGpuPresenter` in a `feat/webgpu-present`
worktree, wire it into `renderDisplay()` with a 2D fallback, and gate it on
byte-exact swapchain readback at 640×480 plus a 600-frame benchmark. The
throwaway probe already showed the expected results: 0.63 ms/frame versus
1.24 ms, and `maxChannelDiff = 0`. Commit the probe as
`scripts/probe-webgpu.mjs`, the benchmark as `tests/bench/display.mjs`, and the
browser test as `tests/browser/display-webgpu.spec.ts`, with the SwiftShader
flag set documented so CI is deterministic and does not mistake a blank headless
canvas for a broken presenter.

## Hardware GPU run (shard, 2026-11-28)

The CI flag set above is software on purpose, but it is not the only way to run
the probe and the display benchmark. All three entry points now honour
`WM_WEBGPU_ARGS` (comma-separated) so a real GPU can be measured without
patching files:

```sh
export VK_ICD_FILENAMES=/path/to/intel_icd.json   # only if the host has no system ICD
export LD_LIBRARY_PATH=/path/to/mesa/lib           # same condition
export WM_WEBGPU_ARGS=--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan
node scripts/probe-webgpu.mjs
node tests/bench/display.mjs
pnpm test:webgpu
```

Both `--enable-features=Vulkan` and `--use-angle=vulkan` are required. With
only `--enable-features=Vulkan` (or neither), Dawn falls back to the bundled
SwiftShader adapter even when a native ICD is visible, and the page canvas then
fails with `OperationError: A valid external Instance reference no longer
exists` — the same failure mode a headless software canvas has.

On an Intel UHD 620 (Mesa 26.0.8 ANV, Vulkan 1.4.335) at 640×480, 600 frames,
headless: `2d-reuse` 3.08 ms, `2d-alloc` 3.91 ms, WebGPU page canvas 2.16 ms
(upload 1.92 + draw 0.20), WebGPU OffscreenCanvas 2.11 ms, `maxChannelDiff = 0`.
The timed region is CPU upload + submit, so the SwiftShader medians (0.63–0.98
ms) are *lower*: an in-process software driver skips the hardware queue round
trip. Numbers and adapter strings are in
`bench/results/2026-11-28T17-05-00Z-host-gpu-shard.json`.

An independent rerun in fresh processes (same host, `render` group) reproduced
the direction with different absolutes: `2d-reuse` 3.505 ms, WebGPU page canvas
2.105 ms (upload 1.89 + draw 0.20), OffscreenCanvas 2.225 ms, all byte-exact at
600/600 frames, `pnpm test:webgpu` 6/6 with adapter `intel/gen-9
fallback=false`. The same run passed the guest-GL gate on hardware WebGL2
(`virgl` renderer, 4096/4096 pixels). Evidence:
`bench/results/2026-11-28T17-14-33Z-host-gpu-shard-reproduction.json`.

## Hardware GPU run (neurovoid, 2026-11-28)

**[measured]** RX 9070 XT (`1002:7550`, RADV GFX1201), Mesa 26.3.1,
Vulkan 1.4.363, Chromium 159.0.8154.6. With the same three hardware flags
above, the headless probe reports `amd/rdna-4`; page canvas and
OffscreenCanvas succeed, readback is byte-exact and there are no page errors.
`pnpm test:webgpu` passes all six unchanged tests.

One 600-frame run at 640×480 measured median/p95 work times (ms): allocating
2D 0.590/0.785, buffer-reusing 2D 0.385/0.530, WebGPU page canvas
0.305/0.425, OffscreenCanvas 0.290/0.450. Each path holds 60 fps, with
92–95 distinct hashes. Both reference checks have `maxChannelDiff=0`.
These are CPU upload/submit times for one run, not GPU execution timings or
a claim about other resolutions. Raw benchmark:
`bench/results/2026-11-28T20-52-08Z-display-webgpu.json`.

The unchanged guest-GL gate also passes on `ANGLE (AMD, Vulkan 1.4.363
(AMD Radeon RX 9070 XT (RADV GFX1201) (0x00007550)), radv)`: 4096/4096
pixels, left RGB 229,51,51 and right 51,229,76. Boot 435 ms, guest package
setup 35.178 s, eglinfo 259 ms, renderer load 47 ms. This verifies guest
readback; it does not add page presentation or guest Vulkan support.

The optional native ARM64 Wine D3D9-over-virgl gate also passes 1/1 on this
host: Wine reports the RX 9070 XT virgl renderer, a HAL device,
`Present=S_OK`, inside RGB 191,32,32, clear RGB 0,0,64 and reference hash
`7a1f26c5`. The existing guest Mesa overrides remain required. An initial
correct frame was followed by an artifact-save failure from overlapping
Playwright output directories; the unchanged gate passed with an isolated
output directory. The persistent profile is `/home/mel/wm-profiles/d3d9-hw`.
Adapter strings, exact guest EGL output, timings and both D3D9 attempts:
`bench/results/2026-11-28T20-52-08Z-host-gpu-neurovoid.json`.
