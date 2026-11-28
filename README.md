# Wirtualize WebMachine

<img src="assets/icon.svg" width="56" height="56" alt="">

**The browser is the hardware.**

WebMachine is a browser-native virtualization platform. It runs real operating
systems, their userspace and — over time — desktop applications and games
locally in a web page, with no remote execution, cloud gaming or native helper.

This repository is pre-alpha. The first milestone is real and verified: a
Linux 7.3 kernel and an Alpine 3.24 userspace boot in Chromium in about one
second, entirely on the client, with a terminal, programmatic process control,
a persistent disk that survives reloads, Web Audio, opt-in networking and a
real 60 fps guest game on the framebuffer.

![Glimmer Meadow, a real aarch64 game, running on the guest framebuffer in WebMachine](docs/media/glimmer.png)

## Try it

```bash
pnpm install
pnpm setup          # optional: fetch the 4 MB Alpine image (gitignored)
pnpm setup:smp      # optional: fetch the SMP kernel for ?cpus=2
pnpm dev            # http://localhost:5173
```

Without the Alpine image the machine boots Unkernel's base shell (busybox and
the `kw` tools). With it, you get Alpine, `apk`, and a persistent root overlay.
URL parameters: `?mem=512`, `?cpus=2`, `?worker=1`, `?jit=0`, `?persist=0`,
`?distro=none`, `?display=0`, `?sound=0`, `?webgpu=1`.

`?webgpu=1` presents the guest framebuffer with WebGPU (`writeTexture` from the
guest's native XRGB8888 bytes plus one full-screen draw) when an adapter is
available, and falls back to the 2D canvas on no adapter, an unsupported
canvas or device loss. The default remains 2D; capability is claimed only
after a frame actually reaches the swapchain. See
[docs/webgpu-display.md](docs/webgpu-display.md).

Networking is opt-in and needs a Wisp relay (the browser cannot open raw
sockets):

```bash
pnpm wisp                  # local relay on ws://127.0.0.1:6001
# then open http://localhost:5173/?wisp=ws://127.0.0.1:6001
```

## Programmatic use

```ts
import { WebMachine } from "@wirtualize/webmachine";

const machine = await WebMachine.boot({ memoryMiB: 256, persistence: true });
machine.onOutput((text) => process.stdout.write(text));

const { stdout } = await machine.exec("uname", ["-a"]);
console.log(stdout); // Linux ... aarch64 Linux

machine.write("apk add htop\n");
await machine.shutdown();
```

The same SDK runs in Node 24+ and browsers with JSPI (Chrome/Edge 137+,
Firefox 153+, Safari 27+).

A `wm` CLI drives the same runtime from a terminal:

```bash
pnpm build
pnpm exec wm info
pnpm exec wm boot -- uname -a
pnpm exec wm boot --mem 512 --distro ./alpine.erofs   # interactive shell
pnpm exec wm image create --name dev --distro ./alpine.erofs --out dev.wmi
pnpm exec wm image inspect dev.wmi
pnpm exec wm boot --image dev.wmi -- uname -m
```

Portable `.wmi` machine definitions are documented in [docs/wmi.md](docs/wmi.md).

## How it works

The first execution backend is [Unkernel](https://github.com/pithings/unkernel):
Linux compiled to WebAssembly with a real MMU, scheduler, ext4, TCP/IP and 9p,
plus an aarch64 user-mode emulator and JIT for unmodified distribution
binaries. The kernel is compiled code, not emulated; only guest userspace is
translated. WebMachine adds lifecycle, console, persistence and a stable SDK
around it, and will add further backends (full-system x86, WebGPU devices)
behind the same contract.

| Layer | Today | Next |
| --- | --- | --- |
| CPU | wasm kernel + aarch64 JIT | x86-64 via v86 / direct translation |
| Memory | wasm linear memory + SAB | snapshots, shared arenas |
| Storage | IndexedDB data disk | OPFS-backed images, `.wmi` |
| Display | ANSI terminal + `/dev/fb0` canvas | WebGPU compositor, virgl |
| Network | — | Wisp / WebTransport |
| Runtime | TypeScript SDK | Rust/WASM devices, CLI |

Read [ARCHITECTURE.md](ARCHITECTURE.md), [ROADMAP.md](ROADMAP.md) and
[STATUS.md](STATUS.md). Current measurements are in `bench/results/`.

## Verification

```bash
pnpm test           # SDK integration: boot, exec, console, frameView (Node)
pnpm test:browser   # Playwright: Chromium boot, Alpine, persistence, display
pnpm test:webgpu    # Playwright: WebGPU presenter, readback, fallback (SwiftShader)
pnpm bench          # fresh-page boot and CPU benchmark
pnpm bench:smp      # parallel speedup on one vs two guest CPUs
pnpm bench:display  # 600 frames of glimmer: 2D vs WebGPU, verified pixels
pnpm probe:webgpu   # adapter, canvas, OffscreenCanvas and readback capabilities
```

The WebGPU tests and benchmark launch Chromium with
`--enable-unsafe-webgpu --use-angle=swiftshader --enable-unsafe-swiftshader
--use-vulkan=swiftshader --enable-features=Vulkan`. On this Linux host that
yields a software SwiftShader adapter; the numbers are CPU and software
rasterisation, not GPU throughput. Pixels are verified with
`copyTextureToBuffer` of an offscreen texture, never with a page screenshot:
headless Chromium composites a WebGPU page canvas blank even when rendering
works.

## Provenance and licenses

Original WebMachine code is MIT. Unkernel's SDK is MIT; its kernel bundle is
GPL-2.0 (Linux + BusyBox). Alpine is redistributed only as a downloaded,
checksum-verified image, not part of this repository. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

WebMachine is an independent project. It is not affiliated with or endorsed by
the Unkernel, v86, Aero, FEX, Wine or Valve projects.
