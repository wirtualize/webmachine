# v64 x86_64 spike

Stage 1 evidence for the planned `v64` x86/x86-64 backend (ADR-0002,
`docs/research/x86-strategy.md`). This directory is an **experiment, not an SDK
integration**: it runs the pinned v64 emulator in headless Chromium, boots a
real Alpine Linux 3.24 x86_64 live ISO, and proves the guest is 64-bit Linux.

Nothing in `packages/core`, the web app, or the Unkernel path is used or
changed. There is no mock or scripted boot.

## What is pinned

| Item | Value |
| --- | --- |
| v64 | [`speedyHKjournalist/v64`](https://github.com/speedyHKjournalist/v64) commit `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` |
| v64 build | release Rust/Wasm (`build/v86.wasm`), release Closure bundle (`build/libv86.js`), `bochs_vga` adapter plugin, `e1000` NIC plugin (`build/v86-e1000.js`, used only with `network: "wisp"`) |
| Guest | Alpine Linux 3.24.0 virt x86_64, `alpine-virt-3.24.0-x86_64.iso`, 66 MiB |
| ISO SHA-256 | `6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102` (the digest v64's `tests/lib/alpine_image.mjs` pins) |
| BIOS | `bios/seabios.bin`, `bios/vgabios.bin` from the same v64 commit |
| Second x86 guest (optional) | Debian 13.8.0 netinst, `debian-13.8.0-amd64-netinst.iso`, 758 MiB, pinned in `scripts/fetch-v64-debian.mjs`; installer language screen only |
| Browser | Playwright 1.65.1 Chromium, headless |

Build artifacts, the ISO and the v64 checkout live in
`experiments/v64/.cache/` and are **gitignored**. No emulator source, BIOS or
OS image is committed. Exact sizes and hashes of the artifacts used for a run
are in `experiments/v64/results/latest.json`.

## Run it

Prerequisites: Node >= 24, `pnpm`, `git`, Rust with the
`wasm32-unknown-unknown` target, `make`, a C compiler, `java` (Closure
Compiler), and Playwright's Chromium (`pnpm exec playwright install chromium`
if it is not already installed). The setup script downloads the pinned
Closure jar itself.

```sh
pnpm install
pnpm setup:v64       # clone v64 at the pinned commit, build, fetch + verify the ISO
pnpm test:v64        # boot, prove x86_64, time the 20k loop, write evidence
pnpm setup:v64-debian  # optional: Debian 13 netinst ISO into .cache/debian/
pnpm test:v64-debian   # Debian installer language screen (installer screen only)
```

`pnpm setup:v64 -- --force` rebuilds/re-downloads. `--no-iso` uses an already
verified cached ISO.

The test writes:

| Path | Contents |
| --- | --- |
| `experiments/v64/results/latest.json` | gate, proof fields, timings, artifact hashes, serial tail |
| `experiments/v64/results/screenshot.png` | full 1024×768 page after the proof and loop |
| `experiments/v64/results/canvas.png` | raw VGA canvas from the emulator |
| `experiments/v64/results/serial.txt` | complete serial console transcript |

The command exits non-zero and `latest.json` says `"gate": "failed"` if any
proof is missing. There is no "pass by timeout".

### Manual look

```sh
node experiments/v64/server.mjs
# open the printed http://127.0.0.1:<port>/
```

The server serves the ISO with HTTP Range support and records the number of
`206` responses; `pnpm test:v64` asserts that at least one range request
happened, so a whole-file download would not satisfy the gate.

## What the gate proves

1. Alpine's serial console reaches `localhost login:` and accepts `root`.
2. `uname -m` prints exactly `x86_64`, and `getconf LONG_BIT` prints `64`.
3. `/proc/cpuinfo` advertises long mode (`lm`).
4. `$((6*7))` is `42`.
5. `printf 'webmachine-v64' | sha256sum` equals
   `882ab8a379aa54b83096ee4bea5b2bf1408f3aec00b651037bd9c1c722d2e043`.
6. The 20 000-iteration BusyBox shell loop finishes, is timed, and the shell
   still answers afterwards.
7. The VGA canvas has a non-trivial number of lit pixels and at least two
   colours. This is text-mode VGA drawn with the guest's font, **not** a
   graphical desktop.
8. The ISO was streamed with HTTP Range (`206`) requests.

Measured numbers are host-specific and are recorded per run; see
`docs/research/v64-spike.md` for the report on the run committed with this
first version.

Run of 2026-11-28 on the development host (11th Gen i5-11400F, 6 threads, 15 GiB,
headless Chromium 159.0.8154.6, release v64 build, one guest CPU, 512 MiB):

| Metric | Result |
| --- | ---: |
| Emulator start → `localhost login:` | 52.2 s |
| Login → shell prompt (`localhost:~#`) | 0.32 s |
| 20 000-iteration BusyBox shell loop (host wall) | 1.86 s |
| same loop, guest `time` real | 1.73 s |
| VGA canvas after the proof | 38 393 lit pixels, 4 colours |
| ISO streamed | 656 `206` responses, 51.6 MiB |

The boot number includes SeaBIOS, the Alpine kernel and initramfs. It is a
full-system PC boot, not an Unkernel boot.

## Limits

- The harness wires a CD-ROM only. v64's v86 fork supports ATA/IDE disks and
  bochs VGA graphics, but the SDK does not expose a writable disk or a
  graphics-mode path, so Windows cannot install or boot yet regardless of
  ISO; those SDK pieces are the prerequisites. (honest)

- **Text-mode display only.** The Alpine virt ISO boots to a serial/VGA text
  console. The canvas proof covers the VGA text renderer; no X server, Wayland
  or 3D path is exercised here. A graphical desktop proof is later work.
- **One guest CPU** in this harness (`cpu_cores: 1`). v64 supports more, but
  the two-core/parallel shape is not measured here.
- **No SDK integration, no snapshot, no persistence, no networking.** This is
  a boot/proof spike. ADR-0002's Stage 1 MVP still has to add the `Machine`
  adapter, serial `exec`, canvas input, stats and snapshot tests.
- **v64 is a young fork.** The run pins one commit and one ISO. It is not a
  compatibility statement about Windows, GPUs or arbitrary x86 images.
- The 66 MiB ISO is downloaded at setup time. Alpine's trademark and the
  image's own licensing apply; it is not redistributed in this repository.
- Boot time includes firmware, kernel and initramfs; it is not comparable to
  Unkernel's ~130 ms unikernel boot.

## Licences

- v64 is BSD-2-Clause, copyright the v86 contributors. The adapter/harness in
  this directory is WebMachine code; the emulator is not vendored.
- The BIOS images are SeaBIOS/SeaVGABIOS (LGPLv3); their licence files are in
  v64's `bios/` directory.
- Alpine Linux is distributed under its own licences; this experiment
  downloads the official image and does not commit it.
