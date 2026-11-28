# Roadmap

Directional milestones, revised when evidence justifies it. Every claim of
completion requires a test or measurement committed to the repository.

## Phase 0 — Foundation and reconnaissance — **complete**

- [x] Repository, pnpm workspace, TypeScript/Rust-ready toolchain.
- [x] Inspect and test Unkernel; decide integration model (ADR-0001).
- [x] `AGENTS.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `STATUS.md`.
- [x] Reproducible build, typecheck, Node and browser tests.
- [x] Benchmark harness with committed results.

## Phase 1 — First working WebMachine — **in progress**

Acceptance: a real Linux environment boots locally in a browser, is
interactive, persistent and programmable.

- [x] Boot Linux 7.3 (wasm) in Chromium.
- [x] Boot Alpine 3.24 userspace; run unmodified aarch64 binaries.
- [x] Interactive ANSI terminal with resize and input.
- [x] Programmatic `exec` / `spawn`, console replay, lifecycle events.
- [x] Persistent disk surviving reload (IndexedDB).
- [x] Minimal SDK (`@wirtualize/webmachine`) and browser demo.
- [x] Playwright integration tests (boot, Alpine, terminal, persistence).
- [x] Startup, memory and CPU benchmarks with JIT comparison.
- [x] Framebuffer demo (`/dev/fb0`), keyboard/mouse forwarding, and a real
  graphical guest program (`glimmer`, 60 fps).
- [x] Web Audio output for guest ALSA/PCM streams.
- [x] Networking in the demo (Wisp), explicit opt-in, verified end-to-end.
- [x] Snapshot/restore API with measured sizes/times (same session).
- [x] UI suspend/resume for in-memory machines, verified with a guest file.
- [x] Durable suspend: encoded snapshot (~16 MB for 128 MiB) in IndexedDB,
  resumed after a page reload.
- [x] Host↔guest shared folder over 9p (upload/list/download, both directions).
- [x] Persist shared-folder root files in IndexedDB across reloads.
- [ ] Shared-folder subdirectories/OPFS and mounts in worker mode.
- [x] Snapshot with persistent-disk identity: the SDK holds the inline
  `CowDisk`, resumes it in session, reopens the same IndexedDB identity and
  generation after a reload, and surfaces Unkernel's mismatch error.
- [ ] Streaming/compressed snapshots; worker/SMP and custom-kernel
  persistent-disk snapshots.
- [ ] Package the SDK and CLI; document embedding and hosting headers.
- [x] SMP machine with 2 CPUs (SMP kernel bundle + workers); measured
  1.35× parallel speedup on two shell loops.
- [ ] Test on Firefox and Safari (JSPI availability varies).
- [ ] Publish an architecture diagram and a 2-minute demo recording.

Next immediate work: v64 behind the shared Machine contract, browser x86-64
demo, streaming snapshots, browser-side image loading, headed/hardware WebGPU
validation, Firefox/Safari.

## Phase 2 — Runtime infrastructure

- Backend/device interfaces informed by a second backend (likely x86).
- [x] Two independent worker-backed machines in one page (API-level test).
- [ ] Multiple-machine UI, resource limits, scheduling and isolation; SMP backend.
- [x] `.wmi/1` machine definitions: schema, path validation, layer sizes and
  checksums, `wm image create|inspect`, `wm boot --image` (manifest + sidecar
  layers).
- [x] Single-file `.wmi` container: deterministic gzip+ustar, `wm image
  pack|inspect|unpack`, verified layer hashes, and boot from a container with
  temporary extraction (unsigned).
- [ ] Signatures and browser-side image loading.
- Snapshots, restore and migration between tabs/devices.
- Observability: structured logs, counters, profile export, error taxonomy.
- SDK stability: semver, API docs, typed events, cancellation everywhere.

## Phase 3 — Hardware acceleration

- [x] WebGPU capability, presentation-cost and guest-graphics research
  (`docs/research/webgpu.md`): no hardware adapter on this host; 2D path
  1.24 ms/frame vs 0.63 ms direct upload in a measured prototype.
- [x] `frameView()` + `WebGpuPresenter` with 2D fallback, byte-exact readback
  test and 600-frame benchmark; deterministic SwiftShader CI path
  (`docs/webgpu-display.md`; median 0.81 ms/frame vs 1.19 ms allocating 2D at
  640×480, `maxChannelDiff` 0, software adapter).
- [ ] `/dev/fb0` path for 2D and a WebGPU compositor (covered by the above).
- [ ] 1280×720 presentation and damage tracking; headed GPU compositor test.
- [x] virgl/WebGL2 path for OpenGL guests (`gl: true`, `?gl=1`): real Debian
  13.7 + Mesa 25.0.7 guest, `eglinfo` renderer `virgl (...)`, GLES 3.0, and a
  64×64 draw read back non-blank; functional only (readback, not page
  presentation, no throughput claim). `pnpm test:gl`; see `docs/guest-gl.md`.
- [ ] Guest-GL performance versus software, virtio-gpu/KMS scanout (`gpu`), and
  presentation of a GL client's frames.
- Evaluate Vulkan→WebGPU (wgpu/Naga, vkd3d-proton) with real workloads.
- Zero-copy frame transport via SharedArrayBuffer; shader/pipeline caches.
- Benchmarks: frame time, command submission, shader compile, readback.

## Phase 4 — Binary compatibility

Research complete; decision in ADR-0002.

- [x] Stage 1a: v64 boot spike (pinned release build, Alpine x86_64, serial
  proof, VGA canvas, 52 s boot, 1.84 s 20k loop); `pnpm test:v64`.
- [ ] Stage 1b: v64 SDK backend MVP (`backend: "v64"`, serial `exec`, canvas
  input, stats, snapshot/disk tests, declared boot budget).
  - [x] Browser lab page `/v64.html`: pinned bundle loading, 512 MiB/one-CPU
    Alpine boot, VGA canvas, serial log and command form, PS/2 keyboard
    forwarding, honest limits and a deterministic Playwright gate
    (`pnpm test:v64-demo`, `apps/web/v64-results/`). The SDK is still not
    behind the shared `Machine` contract.
- [ ] Stage 2: legacy 32-bit Windows/DOS images with documented recipes.
- [ ] box64 inside Unkernel for x86-64 Linux user binaries, measured against
  the v64 path before investing further.
- [ ] Differential instruction tests against a reference CPU model; SIMD,
  atomics, threads, floating-point edge cases.
- [ ] AOT translation and persistent compilation caches; profile hot paths.
- [x] Comparative evaluation of v64, v86_64, v86, Aero, QEMU-wasm (measured;
  see `docs/research/x86-strategy.md`).
- Do not build a monolithic x86 backend or a new JIT; partition adapters and
  validate each stage independently.

## Phase 5 — Windows and gaming

- Wine/Proton on aarch64 or x86 backend; start with selected 32-bit and older
  DirectX/OpenGL titles.
- DXVK/VKD3D-Proton only on a real Vulkan surface; otherwise defer.
- Compatibility matrix with reproducible test programs.
- Steam client is a long-term objective; respect licensing and distribution.

## Phase 6 — General-purpose platform

- Portable images, snapshots, offline apps, multiple machines.
- Browser development environments and sandboxed agent machines.
- Native WebMachine applications and a stable SDK/ABI.
- Launcher, image manager, sharing and provenance tooling.

## Non-goals for now

- Cloud execution or remote streaming.
- Reproducing physical PC hardware that browser-native devices can replace.
- A custom CPU ISA or custom Linux port when existing code suffices.
- Frontend polish before the runtime is functional.
