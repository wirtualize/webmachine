# Architecture

Status: 2026-11-30. This document describes what is implemented, not an
aspiration. Future work is marked **planned**.

## 1. Execution model

WebMachine is a browser-native machine. A machine is a WebAssembly module (or
several) plus virtual devices, driven by a TypeScript host runtime.

The first backend, `unkernel`, is deliberately not a full-system PC emulator:

```
 guest aarch64 ELF programs
        │  (unmodified Alpine / Debian binaries)
        ▼
 kwemu user-mode CPU + JIT          ── compiled into the kernel wasm
        │  syscalls, faults, threads
        ▼
 Linux 7.3 kernel (arch/wasm)       ── compiled to wasm, real MMU/scheduler
        │  virtio-like kw* devices over wasm imports + vsock
        ▼
 WebMachine SDK (TypeScript)        ── lifecycle, console, disks, events
        │
        ▼
 Browser: Workers, IndexedDB/OPFS, xterm, WebGPU, WebAudio
```

Key property: the kernel is compiled code. Syscalls, page faults, `fork`,
ext4, TCP/IP and 9p execute natively in wasm. Only userspace instructions are
translated (aarch64 → wasm, with a JIT tier for hot code). This gives Linux's
own semantics and sub-second boot without emulating a PC. The UP kernel is the
default; an SMP release bundle with `cpus: 2` and worker mode is verified, each
CPU running in its own worker over shared memory.

`packages/core` wraps the pinned `unkernel` SDK. It owns:

- lifecycle and state machine (`created → booting → running → stopping →
  stopped | failed`);
- console capture: a 256 KiB replay buffer, a stream pump that also captures
  output produced before the host attached listeners;
- event delivery (`state`, `output`, `progress`, `exit`);
- persistence setup (a bundled-template data disk backed by IndexedDB);
- capability reporting and support checks;
- a narrow process API (`exec`, `spawn` on ptys or pipes), `sync`, `stats`,
  `snapshot`, `stop`, clean `shutdown`.

The raw `KernelHandle` is exposed as `machine.kernel` as an escape hatch, not
as the stable contract.

## 2. Boot path

1. `WebMachine.boot(spec)` validates the spec and calls `checkSupport()`
   (JSPI, BigInt, memory64).
2. Persistence, if requested, is attached as a copy-on-write data disk whose
   overlay lives in IndexedDB; the kernel's bundled kwsparse template seeds it
   on first use. Inline with the bundled kernel, the SDK loads and compiles the
   module once, reads its `unkernel.datadisk` section, opens the disk itself
   (`openDataDisk()`), and passes the compiled module and `CowDisk` to
   `createKernel()`. That retains the disk's store identity and write
   generation for snapshots. Worker mode and custom kernels use the
   `{ kind: "data", template: "bundled" }` spec instead, where object handles
   cannot cross the thread boundary or would need a second compile.
3. `createKernel()` streams and compiles the bundled `unkernel.wasm`
   (~11 MB, kernel + base initramfs), then boots. An optional distro image
   (erofs/ext4) is attached read-only as `/dev/wda` and read lazily via HTTP
   Range requests.
4. The kernel starts `/init`. With a distro it mounts the image read-only
   under an overlay root and runs the distribution's init; without one it
   starts the base shell (BusyBox + `kw` tools).
5. The SDK pumps the console stream, which replays output since boot and then
   goes live. `exec`/`spawn` are served by the guest's `kwtty` over vsock;
   terminal sessions get their own pty.
6. A guest program opening `/dev/fb0` raises a display event. The demo
   switches to a canvas, copies RGBA frames in a `requestAnimationFrame` loop
   (640×480 in the current configuration) and forwards keyboard, pointer and
   wheel events to the guest's evdev devices. Verified with Alpine's
   `glimmer`, a real 60 fps game. With `?webgpu=1` the demo instead uploads the
   guest's native XRGB8888 bytes through `frameView()` and presents with one
   WebGPU full-screen draw; a 2D canvas remains the fallback. See
   `docs/webgpu-display.md`.
7. With `gl: true` (`?gl=1` in the demo), the SDK forwards guest GL to
   Unkernel. The guest's Mesa `virpipe` driver talks over vsock to
   virglrenderer compiled to wasm on one page WebGL2 context; frames return to
   the guest by readback. The renderer is lazy (first guest GL use) and
   `machine.gl` reports its state. This is not display presentation: nothing
   from it appears in the page canvas. Verified in Debian 13.7 with Mesa
   25.0.7 (`eglinfo` renderer `virgl (...)`, GLES 3.0) and a real 64×64 draw
   read back; see `docs/guest-gl.md`. `gpu: true` also exposes virtio-gpu but
   that device was not exercised.

Measured on the development host (Chromium 159, 256 MiB): SDK boot
~125–140 ms; page load to running ~0.4–0.7 s; Alpine prompt immediately after.

## 3. Virtual devices (current)

| Device | Mechanism | State |
| --- | --- | --- |
| Console | wasm host callbacks, ANSI stream | implemented |
| Terminal sessions | vsock + `kwtty`, pty or pipes | implemented |
| Disk | `kwblk` virtio-like block device; IndexedDB overlay | implemented |
| Filesystem sharing | 9p over vsock (`mounts`); demo `/mnt/work`, full tree in OPFS with IndexedDB fallback (ADR-0010) | implemented (inline mode; no worker mount) |
| Network | `kwnet` via direct host sockets (Node) or Wisp proxy; DHCP/DNS in the guest | implemented, opt-in |
| Framebuffer | `/dev/fb0` (`kwfb`), RGBA frames, canvas at 60 fps | implemented |
| WebGPU presentation | `frameView()` + `writeTexture` + full-screen draw, 2D fallback | implemented, opt-in (`?webgpu=1`) |
| Input | evdev keyboard/mouse/tablet, forwarded from the canvas | implemented |
| Audio | ALSA + `/dev/dsp`, Web Audio sink, AudioWorklet | implemented |
| GPU | guest GL: `virglrenderer` wasm on page WebGL2, vtest over vsock; opt-in `gl` | implemented, opt-in, functional only |
| virtio-gpu | `/dev/dri`, KMS/3D on the GL renderer; opt-in `gpu` | forwarded, not exercised |

Devices are not abstracted behind a speculative interface yet. The SDK
contract exists because applications need it; a device ABI will be designed
when a second backend or a Rust/WASM device implementation requires it.

## 4. Storage and persistence

- Root filesystem: read-only distro image + overlay. With a data disk, each
  distro's changes live under `/data/distros/<name>/`.
- Data disk: copy-on-write blocks, IndexedDB store, generation counters,
  flush/sync semantics. `sync()` waits for disk flushes. The SDK holds the
  one-tab lock (`navigator.locks`, BroadcastChannel fallback) for the
  machine's lifetime; a second tab boots with an in-memory disk and an
  explicit `persistence.notice`, never a silent second writer.
- Verified: a file written in Alpine survives a full page reload (Playwright
  test `persists guest files across a page reload`).
- Snapshot/restore: `snapshot({ stop: true })` copies guest memory and device
  state (134 MB in ~13 ms for a 128 MiB machine; restore ~52 ms), and
  `WebMachine.restore()` resumes it in the same session. `snapshotBytes()`
  encodes it compactly (128 MiB guest with a small workload: ~16 MB), and
  `snapshotCompressedBytes()` wraps that exact encoding in a `KWZIP01` gzip
  container (ADR-0009; measured 18–21% of raw for a 128 MiB base-shell/Alpine
  guest, ~0.3 s to encode and ~0.1 s to decode here). Compression is
  CPU-bound and non-streaming: restore needs the complete container and
  allocates the full raw snapshot. `restoreBytes()` detects either format, so
  the demo can store compressed containers in IndexedDB and still resume raw
  snapshots written by older builds. A snapshot
  seals every disk (`snapshotSeal()`) and waits for the IndexedDB commit, so
  the stored write generation is the snapshot's. Inline with the bundled
  kernel the SDK holds the `CowDisk`: an in-session resume passes that exact
  object, and a reload reopen adopts the same store identity and generation.
  Unkernel checks both and rejects a disk written after the snapshot. The demo
  shows suspend when the SDK holds the disk; after a reload it defers the
  automatic boot so nothing advances the disk before *resume saved*, and
  surfaces the generation error if the disk did change. Worker/SMP and
  custom-kernel machines still use a spec-built disk and do not support this.
- Shared folder: the page still mounts a `MemoryFs` at `/mnt/work`, but its
  tree is restored from and mirrored to OPFS when `navigator.storage.
  getDirectory()` is writable, with the `webmachine-workspace` IndexedDB store
  as the fallback (ADR-0010). Uploads (files or directories), guest writes,
  renames and removals update both; a quota/write error is reported and the
  guest-visible copy stays. Paths are validated in the folder API. Worker/SMP
  machines have no mount because the SDK does not transfer an `Fs` into a
  worker.
- `.wmi/1` machine definitions: a validated JSON manifest with backend/device
  configuration and size/SHA-256-checked sidecar layers; `wm image` creates and
  inspects them, `wm boot --image` verifies and boots, and the browser loader
  verifies a single-file container and boots its distro from an in-memory
  read-only BlockDevice. Ed25519 signatures and both trust stores (CLI keyring,
  per-origin browser store) are implemented (ADR-0008).
- Demo suspend/resume: in-memory, durable after reload, compressed into a gzip
  `KWZIP01` container and stored as a chunk manifest with per-chunk SHA-256
  (ADR-0009). Both directions stream through one chunk at a time, and a new
  snapshot replaces the old one in a single transaction (ADR-0015). The shared folder is OPFS-first with an IndexedDB fallback and
  cross-tab Web Locks (ADR-0010).
- **Planned**: OPFS-backed distro images, disk size
  management.

## 5. Browser constraints and how they shape the design

| Constraint | Consequence |
| --- | --- |
| JSPI required | Boot fails with a clear message on unsupported browsers. |
| COOP/COEP for SAB | Dev/preview servers send isolation headers; production must too. |
| No native codegen / W^X | Guests run in wasm; JIT emits wasm modules, not machine code. |
| 4 GiB (or memory64) linear memory | Guest RAM is fixed at boot; defaults and fallbacks are explicit. |
| No signals | Guest signals are modeled by the kernel/emulator, not host signals. |
| No arbitrary TCP | Networking goes through host-mediated Wisp or direct (Node) backends. |
| Storage quota / eviction | Persistence reports failures; never silently claims durability. |
| One kernel per thread | Worker mode is opt-in; SMP (`cpus > 1`) requires the SMP kernel bundle, worker mode and cross-origin isolation. |

## 6. Security model

- Guest code, disk images and network input are untrusted.
- The wasm sandbox plus browser origin isolation is the primary boundary.
- The SDK does not `eval` guest data or inject it into the DOM; terminal
  output goes through xterm's parser.
- No network device is attached unless requested. The demo enables it only
  with an explicit `?wisp=ws://…` URL; the relay is a separate trust boundary
  that sees destination host names and plain HTTP, while guest TLS stays
  end-to-end.
- COOP/COEP increases isolation but can break embeds; it is a deployment
  requirement, not a security guarantee by itself.
- **Planned**: explicit capability grants and fuzzing of the disk/network
  parsers. Image signatures, the CLI keyring and the browser trust store are
  implemented (ADR-0008); CSP guidance is in
  `docs/embedding.md#content-security-policy`.

## 7. Roadmap-level architecture

- **Full-system x86**: v64 (a v86 fork with long mode, BSD-2-Clause) is the
  second backend, as a separate Stage 1 SDK (`packages/v64`, experimental,
  behind the runtime adapter rather than `packages/core`). It boots a real
  Alpine x86_64 ISO (64–77 s in committed gates), Debian 13's installer screen,
  and — as a lab, on a stripped image — Windows 10 LTSC: install, first boot,
  e1000/Wisp NIC and a local-account desktop (see `STATUS.md` and
  `experiments/windows/`). SeaBIOS or OVMF UEFI, 1–8 CPUs, TPM 2.0, an opt-in
  network and a sparse IndexedDB disk; Secure Boot is wired but not gated. See
  `docs/research/x86-strategy.md` and ADR-0002.
- **Binaries**: FEX/Box64 are host-native translators; compiling them to wasm
  is constrained by signals, JIT and address space. Direct x86→wasm translation
  is preferred where measured viable. Wine/Proton run only inside a guest;
  browsers lack the Vulkan 1.3 surface DXVK/VKD3D require, and v64's Windows
  path is a real Windows guest with a paravirtual GPU. See
  `docs/research/wine.md`.
- **GPU**: design around WebGPU, not physical GPU emulation. The framebuffer
  presentation path is implemented: `frameView()` avoids the CPU swizzle and
  allocation, and `WebGpuPresenter` uploads the guest's XRGB8888 bytes with
  `writeTexture` plus one full-screen draw. Measured 0.63–1.25 ms/frame across
  six 600-frame runs (median 0.81) with byte-exact output, against 1.19 ms for
  the allocating 2D path and 0.82 ms for the buffer-reusing 2D path at 640×480
  on SwiftShader; the 2D canvas stays as the fallback. Guest OpenGL is now
  wired through Unkernel's virglrenderer wasm path (`gl: true`, opt-in; Debian
  + Mesa verified, functional only, readback not presentation). Next:
  virtio-gpu/KMS scanout, a VA-API/Vulkan path and measured guest-GL
  throughput. See `docs/research/webgpu.md`, `docs/webgpu-display.md` and
  `docs/guest-gl.md`.
- **Images**: a `.wmi` container with a manifest, kernel, initramfs, disk
  layers, device config and checksums.

## 8. Decisions

- ADR-0001: Unkernel as the initial execution backend.
- ADR-0002: v64 as the x86/x86-64 full-system backend.
- ADR-0003: SDK-owned persistent data disks and identity-checked snapshots;
  restore requires a matching store identity and write generation.
- ADR-0004: guest OpenGL is opt-in (`gl`, `?gl=1`) through Unkernel's
  GPL-2.0-or-later virglrenderer module; renderer status in `machine.gl`,
  readback only, separate optional gate.
- ADR-0005: Hangover 11.16 ARM64EC/FEX is the preferred x86-64 Wine path;
  Box64 remains the fallback.
- More ADRs go in `docs/decisions/` when a choice is consequential and
  evidence-backed.
