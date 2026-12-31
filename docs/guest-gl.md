# Guest OpenGL: virglrenderer on the page's WebGL2

Status: 2026-11-28, branch `feat/guest-gl`. This document records a reproduced
guest GL path, not a compatibility matrix. It was measured on the development
host (Ubuntu Server VM, Chromium 159 headless, SwiftShader software WebGL2).

## What works

Unkernel can give the guest Mesa a renderer: `virglrenderer` 1.3.0 compiled to
wasm runs on one `OffscreenCanvas` WebGL2 context of the page, and the guest's
Mesa `virpipe` driver sends GL commands over vsock (port 1019) to it. Frames
come back to the guest by readback. With `gl` and `gpu`, a KMS GL client's
scanout is also presented live in the page's display canvas (below); without
`gpu` this is only the vtest path, not a virtual desktop.

```
guest Mesa (virpipe) → vtest bridge over vsock → virgl.wasm (virglrenderer)
    → page WebGL2 (SwiftShader here) → readback to the guest
```

WebMachine now forwards explicit opt-ins and exposes the renderer state:

```ts
const machine = await WebMachine.boot({
  distroUrl: "/distros/debian.erofs",
  gl: true,   // guest OpenGL via virglrenderer on WebGL2
  gpu: true,  // virtio-gpu device; with `gl` a KMS GL client's scanout can be presented
});
machine.gl;      // { state: "idle" | "loading" | "ready" | "lost" | "failed", what, webgl, loadMs, error, ... }
machine.kernel.gl.ready;  // escape hatch: linked; resolves once the guest forwarder is up
machine.kernel.gl.load(); // load the renderer now instead of on first guest GL use
machine.kernel.gl.gpu;    // with gpu: scanout/drawFrame/frame/texture
machine.gpu;              // with both gl and gpu and WebGL2: scanout/drawFrame/stats
```

Presenting a guest GL client's scanout in the page canvas needs **both**
`gl: true` and `gpu: true` (plus a WebGL2-capable browser): `gl` alone is
guest readback, and `gpu` alone is a 2D KMS device with dumb buffers. With both,
`?gl=1&gpu=1` in the demo shows a KMS GL client (kmscube, a compositor) live in
the display canvas; the page never reads the frame back to the CPU.

### Bounds and context lifecycle

Guest-driven scanout and framebuffer dimensions are bounded to **8192 px per
side and 33,554,432 pixels total** (8K UHD, at most 128 MiB RGBA). The same
bound is enforced at every layer, before Unkernel allocates:

- `packages/core/src/gpu-guard.ts` wraps the inline kernel's virtio-gpu
  `notify(q)` and rewrites an out-of-range `SET_SCANOUT`,
  `RESOURCE_CREATE_2D` or `RESOURCE_CREATE_3D` command to zero dimensions
  before `VirtioGpu` can allocate its `4 * w * h` 2D host backing or record a
  scanout mode. (`VirtioGpu` is Unkernel's; the guard is the SDK boundary
  around it.)
- Worker-mode kernels run `VirtioGpu` inside Unkernel's kernel worker, where
  there is no host object to patch and the worker's 2D `SET_SCANOUT` would
  allocate its host backing before the page-side renderer guard saw a message.
  `packages/core/src/worker-gpu-guard.ts` therefore intercepts the kernel
  worker source at spawn (`Blob` on the web, `Worker` on Node) and routes each
  virtio-gpu command read through the same bound before the worker processes
  it. The transformation is pinned to the Unkernel worker layout and fails
  loudly if a kernel worker no longer matches. (`tests/browser` worker+GL was
  not rerun in this pass; the Node worker path and the guard transformation
  are covered by `packages/core/test/worker-gpu-guard.test.ts`.)
- `packages/core/src/scanout.ts` refuses an out-of-range renderer scanout in
  `GpuScanout.scanout`, and wraps `GpuRenderer.call/post` to reject oversized
  `SET_SCANOUT`/`RESOURCE_CREATE_3D` commands before Unkernel's renderer resizes
  its own WebGL2 canvas or creates the GPU resource.
- `WebMachine` ignores out-of-range `onDisplay` modes, rejects
  `setDisplaySize` beyond the bound, and refuses `frame()`, `frameView()` and
  `readFrame()` before Unkernel's `w * h * 4` readback allocates.
- The web page checks the same bound before resizing its canvas or building
  `ImageData`.

For WebGL2 context lifecycle, `packages/core/src/gl-contexts.ts` passes the GL
loader a per-machine wrapper module URL that intercepts every
`Module.virgl.init(gl)` call (including renewals after a context loss) and
records the context independently of what the page observed. `release()` is
terminal: it loses every recorded context, revokes the wrapper URL, and loses
any late renewal context immediately.

`gl` and `gpu` default to `false`. In Node there is no WebGL2, so Unkernel logs
and ignores `gl`; `machine.gl` and `machine.gpu` are then `undefined` and the
SDK does not claim virgl in `capabilities.graphics`. Worker mode runs the GL
host on the page thread; this pass did not exercise worker + gl.

The demo accepts `?gl=1` and `?gpu=1` together for page presentation. With
`?gl=1` and no explicit `?distro=`, it prefers the Debian image and says so
when the image is missing. The status bar shows
`gl: off | idle | loading | ready | failed` with the renderer string in its
tooltip. The 2D framebuffer and WebGPU presentation paths are unchanged.

## Reproduced evidence

Environment: Debian 13.7 (trixie) userspace from Unkernel's pinned release,
Linux 7.3.4+ (arch/wasm), 512 MiB guest RAM, Chromium 159 with SwiftShader
(`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) ...), SwiftShader
driver)`). Packages installed in the guest over a local Wisp relay:

| Package | Version |
| --- | --- |
| `mesa-utils` | 9.0.0-2+b2 |
| `libegl-mesa0` | 25.0.7-2+deb13u1 |
| `libgl1-mesa-dri` | 25.0.7-2+deb13u1 (pulled in by `mesa-utils`) |
| `libgles2` | 1.7.0-1+b2 |

Commands:

```bash
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends mesa-utils libegl-mesa0 libgles2
GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 eglinfo -B -p surfaceless
```

`eglinfo` output (renderer string is the claim):

```
Surfaceless platform:
EGL API version: 1.5
EGL vendor string: Mesa Project
EGL client APIs: OpenGL OpenGL_ES
OpenGL compatibility profile renderer: virgl (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)
OpenGL compatibility profile version: 2.1 Mesa 25.0.7-2+deb13u1
OpenGL ES profile renderer: virgl (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)
OpenGL ES profile version: OpenGL ES 3.0 Mesa 25.0.7-2+deb13u1
OpenGL ES profile shading language version: OpenGL ES GLSL ES 3.00
```

The host side reported:

```
machine.gl.what  = "virglrenderer (wasm) on WebGL 2.0 (OpenGL ES 3.0 Chromium)"
machine.gl.webgl = "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)
                    (0x0000C0DE)), SwiftShader driver)"
machine.gl.state = "ready", loadMs ≈ 70–137 ms
```

`GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 glxinfo -B` fails with
`unable to open display` because there is no X server; that is expected for the
surfaceless path, not a GL failure.

### A rendered, non-blank frame

`tests/guest-gl/glframe.c` (WebMachine code, MIT) is a small EGL surfaceless +
GLES2 program. It compiles two shaders, draws two coloured triangles, and reads
the 64×64 framebuffer with `glReadPixels`. Built with
`zig cc -target aarch64-linux-gnu` (or `aarch64-linux-gnu-gcc`) and run in the
guest:

```
GL_VENDOR: Mesa
GL_RENDERER: virgl (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Sub...)
GL_VERSION: OpenGL ES 3.0 Mesa 25.0.7-2+deb13u1
readback 64x64 nonzero=4096 colors=2
pixel left=230,51,51 right=51,230,76
fnv1a32=229b1dc5
```

All 4096 pixels are non-zero, the left half is red (`230,51,51`) and the right
half green (`51,230,76`); the PNG below is that readback, converted from the
PPM the probe wrote to the shared folder.

![64x64 GLES2 readback through guest Mesa virpipe and virglrenderer](media/guest-gl-64x64.png)

### Measured times

Fresh browser context, 512 MiB Debian, `pnpm test:gl` on 2026-11-28:

| Stage | Time |
| --- | ---: |
| Page load → machine `running` | 0.90 s (0.53 s on a warm reload; range 0.5–0.9 s) |
| `apt-get update` + `apt-get install` (cold apt cache) | 73.1 s (range 72–76 s) |
| `eglinfo -B -p surfaceless` | 0.51 s (range 0.51–0.57 s) |
| Renderer load (fetch/compile `virgl.wasm`, WebGL2 context, start) | 0.07–0.16 s |
| Whole gate (Playwright, one test) | 1.3 min |

No frame-rate claim is made. These are SwiftShader software-WebGL2 numbers and
a functional proof, not a performance result.

## Reproduce

```bash
pnpm install
node scripts/fetch-distro.mjs debian   # 78 MB, gitignored, SHA-256 verified
pnpm test:gl                           # optional Playwright gate, ~1.3 min
```

The gate is excluded from `pnpm test:browser` and from push CI. It skips only
when `apps/web/public/distros/debian.erofs` is absent, with the fetch command in
the skip reason. It fails on a missing package, a non-`virgl` renderer or a
page error; when `tests/guest-gl/glframe` has been built it also fails on a
blank frame. Without an aarch64 C compiler that binary is not built, the
mandatory `eglinfo` renderer assertion still runs, and the test records a
`frame-not-run` annotation instead of pretending.

A manual optional workflow lives in `.github/workflows/guest-gl.yml`
(`workflow_dispatch` and weekly); it is not part of push CI.

## Limits

- Functional path only: GL 2.1 / GLES 3.0 through Mesa's `virpipe` (readback
  path) or a KMS client using GBM/EGL (`glscanout`, `kmscube`), with page
  presentation requiring both `gl` and `gpu` and a WebGL2-capable browser. No
  desktop, no X/Wayland session and no DRI3 protocol support are claimed.
- Guest GL is slow under SwiftShader; no hardware WebGL2 was available on this
  host. The renderer string proves virgl, not throughput. It has since been
  rerun on a second host (Intel UHD 620, ANGLE/Vulkan, Mesa 26.0.8) with
  `WM_WEBGPU_ARGS=--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan
  pnpm test:gl`: `eglinfo` still reports `virgl (...)`, the 64×64 frame reads
  back 4096/4096 non-zero pixels, and the page WebGL2 string is
  `ANGLE (Intel, Vulkan 1.4.335 (Intel(R) UHD Graphics 620 ...))`. Evidence:
  `bench/results/2026-11-28T17-05-00Z-host-gpu-shard.json`.
- The Debian image carries no Mesa packages; they are installed at runtime and
  need network. A 4 GiB data disk (`persistence: true`) is required for the
  install; without one the image's small in-RAM overlay runs out of space.
- `gpu: true` without `gl` is a 2D KMS device (dumb buffers only). Page
  presentation of a guest GL client requires both `gl: true` and `gpu: true`
  and a WebGL2-capable browser; see the presentation gate in
  `tests/browser/guest-gl.spec.ts`.
- Worker-mode virtio-gpu command bounds are enforced in the worker source
  (Node worker boot and the transformation are tested; a browser worker+GL
  run was not part of this pass). Snapshot/restore of a machine with a loaded
  renderer is unverified here. WebGL2 context loss is recovered: the loss is reported, the
  next GL client gets a new renderer, and the presentation gate asserts it
  presents again; all loader contexts are released on stop/failure.
- The guest's `GL_RENDERER` string is truncated by Mesa to 64 characters;
  `eglinfo` and the probe both show the truncated form, ending `(Sub...`.

## Licensing and provenance

- Unkernel `virgl.mjs` / `virgl.wasm`: GPL-2.0-or-later module wrapping
  virglrenderer (MIT, Mesa-derived), Emscripten runtime (MIT), musl (MIT) and
  compiler-rt (Apache-2.0 WITH LLVM-exception). Fetched only when `gl` is
  requested and loaded on the guest's first GL use. See
  `THIRD_PARTY_NOTICES.md`.
- Debian image: downloaded from the pinned Unkernel release, not committed;
  Debian's package licenses apply.
- `tests/guest-gl/glframe.c` and the WebMachine wiring: MIT.
