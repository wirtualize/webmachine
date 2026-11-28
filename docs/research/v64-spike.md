# v64 x86_64 spike — measured report

Status: Stage 1 spike, **measured**. Branch `feat/v64-backend`, 2026-11-28.
The experiment lives in `experiments/v64/`; it does not touch `packages/core`,
the web app, or the Unkernel path. The follow-up SDK MVP built on this spike is
now in `packages/v64/` (see §11); it is not integrated into `packages/core`.

Question: can the pinned `v64` v86 fork boot a real 64-bit Linux in headless
Chromium, prove it is x86-64, render its console, and leave a reproducible test
with honest timings? Yes, with the limits in §8.

## 1. What was run

- Emulator: `speedyHKjournalist/v64` at
  `bc033e209fe7add85f6f66a0b29d8c23ea896eeb`.
- Build: **release** Rust/Wasm (`build/v86.wasm`), release Closure browser
  bundle (`build/libv86.js`, `DEBUG=false`), `bochs_vga` adapter plugin.
  No debug Wasm, no source-mode page.
- Guest: official Alpine Linux 3.24.0 **virt** x86_64 live ISO,
  `alpine-virt-3.24.0-x86_64.iso` (66 MiB), streamed to the emulator with HTTP
  Range requests by `experiments/v64/server.mjs`.
- Firmware: v64's `bios/seabios.bin` and `bios/vgabios.bin`.
- Host: 11th Gen Intel Core i5-11400F, 6 threads, 15 GiB, Ubuntu-class Linux VM,
  Node 24.22.2, headless Chromium 159.0.8154.6 from Playwright 1.65.1.
- Machine: `cpu_type: "x86_64"`, one guest CPU, 512 MiB, 8 MiB VRAM, no NIC,
  no sound card, `console=ttyS0,115200 earlyprintk=serial,ttyS0,115200
  loglevel=7 nokaslr panic=-1 modules=loop,squashfs,sd-mod,usb-storage`.

The page uses only v64's public `V86` constructor and serial API. The experiment
owns the server, page, assertions and report; it does not fork or patch v64.
v64's own `tests/x64/linux_boot.mjs` was read for the boot options and login
sequence; `tests/benchmark/bench64.js`, named in the brief, belongs to
`portlandhodl/v86_64`, not this tree (v64 has `linux-boot.js` and
`system_bench.mjs`).

## 2. Commands

```sh
pnpm install
pnpm setup:v64       # shallow checkout at the pinned SHA, release build, ISO download + SHA-256
pnpm test:v64        # Playwright proof; writes experiments/v64/results/
```

`pnpm setup:v64` clones with `git fetch --depth 1 origin <sha>`, checks out and
verifies the commit, downloads the Closure compiler jar the stock Makefile
pins, runs `make build/v86.wasm build/v86-bochs-vga.js build/libv86.js`, and
downloads the ISO to `.cache/` after checking its SHA-256. `.cache/` and the
serial log are gitignored; no emulator source, BIOS or OS image is committed.

The test server binds to `127.0.0.1` on an ephemeral port, sets
`Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp` and answers byte ranges with
`206`. The test asserts that at least one `206` happened, so a whole-file
download would fail the gate.

## 3. Pinned artifacts

SHA-256 of the exact files used by the reported run:

| Artifact | Size | SHA-256 |
| --- | ---: | --- |
| `build/v86.wasm` | 2 941 336 | `1325eeb2807a710de3397a5963a54482fdaef8446eb61f9e68845ada0bb7284d` |
| `build/libv86.js` | 957 632 | `e92ecd48c2fd7e4dcfb179864a285dca057193c8e24d46b4ea39cad8066ab2b0` |
| `build/v86-bochs-vga.js` | 44 376 | `ce8415006ca38dc53bd807323fc01fcfc47e9d3c31b7aad3934636e4408d1984` |
| `bios/seabios.bin` | 131 072 | `73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98` |
| `bios/vgabios.bin` | 36 352 | `a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880` |
| `alpine-virt-3.24.0-x86_64.iso` | 69 206 016 | `6cd1a38ae05cf96a5d0cbb2ddd6c630834babfeca1ecc5d1f05ec0b06b886102` |

The ISO digest is the one v64's `tests/lib/alpine_image.mjs` pins; the
download was verified against it before boot. Full artifact metadata is in
`experiments/v64/results/latest.json`.

## 4. Measured result

`pnpm test:v64` exited 0. The machine-under-test values are from the committed
run (`experiments/v64/results/latest.json`):

| Metric | Result |
| --- | ---: |
| Emulator start → `localhost login:` | **52.2 s** |
| Page navigation → login | 52.4 s |
| Login → `localhost:~#` | **0.32 s** |
| Page navigation → shell prompt | 52.7 s |
| 20 000-iteration BusyBox shell loop, host write → serial marker | **1.86 s** |
| Same loop, guest `time` real | **1.73 s** |
| Loop throughput | 10 753 iterations/s |
| VGA canvas after the proof | 1024×768, **38 393 lit pixels, 4 colours** |
| ISO transfer | 656 `206` responses, 51 628 032 bytes, 0 full downloads |

The boot time is SeaBIOS + Alpine kernel + initramfs + userspace. It is a
full-system PC boot and is not comparable to Unkernel's ~0.13 s boot. The host
is shared; these are order-of-magnitude numbers, not a benchmark score.

## 5. Proof

The serial transcript in the reported run contains:

```
V64_PROOF_BEGIN
x86_64
64
flags : fpu de pse tsc ... syscall nx rdtscp lm ... sse4_2 ... avx ... avx2 ...
V64_ARITH=42
882ab8a379aa54b83096ee4bea5b2bf1408f3aec00b651037bd9c1c722d2e043  -
V64_PROOF_END
real    0m 1.73s
user    0m 1.62s
sys     0m 0.00s
V64_LOOP_DONE
V64_SHELL_ALIVE
```

- (a) `uname -m` is exactly `x86_64`; `getconf LONG_BIT` is `64`; the kernel
  line is `Linux ... 6.18.35-0-virt ... x86_64`, and `/proc/cpuinfo` advertises
  `lm` (long mode), plus SSE4.2/AVX/AVX2.
- (b) `$((6*7))` is `42`; `sha256("webmachine-v64")` is
  `882ab8a3…e043`, checked against a host-computed constant. A wrong guest
  output fails the test.
- (c) The canvas is non-trivial: 38 393 lit pixels and 4 colours. This is the
  VGA **text** console drawn by v64's `bochs_vga` adapter with the guest's font.
  The proof output was mirrored to `/dev/tty1` with `tee` so the screenshot
  contains the guest's own `x86_64` / checksum / loop output, not only the boot
  screen. There is no X server, Wayland or 3D here.
- (d) Boot/login and the 20k loop are measured by the harness; the loop is
  timed from the serial write to the arrival of the last marker byte, with the
  guest's `time` output recorded alongside.

Evidence files:

| Path | Contents |
| --- | --- |
| `experiments/v64/results/latest.json` | gate, proof, timings, artifact hashes, serial tail, browser/host |
| `experiments/v64/results/screenshot.png` | full 1024×768 page; Alpine boot console + proof output on VGA |
| `experiments/v64/results/canvas.png` | raw 1024×768 VGA canvas |
| `experiments/v64/results/serial.txt` | full serial transcript |

The screenshot committed with the run shows the Alpine boot console and, below
the login prompt, `x86_64`, `64`, the `lm` flags line, `V64_ARITH=42`, the
SHA-256 line, `real 0m 1.73s` and `V64_LOOP_DONE`. The first character of the
first mirrored proof line is clipped by the tty1/getty cursor state; the values
are readable.

## 6. Measured vs claimed

- This report **measured** one Alpine 3.24 x86_64 virt ISO on one v64 commit,
  one core, one Chromium build and one host.
- The research report previously measured v64's own two-core Alpine gate at
  67.7 s login and a one-core Alpine 3.19 ISO login at 42.7 s, both in Node with
  the debug build. Those are different builds, guests and hosts; the 52.2 s
  here is a Chromium, release-build, virt-ISO number and should not be read as
  a regression or improvement against them.
- v64's `docs/x86-64.md` claims 1/2/4-core Alpine boots and Windows 8.1 x64
  with D3D9–11. **Only the one-core Linux boot and text display are
  reproduced here.** Windows, graphics, SMP and 3D are not claimed by this
  spike.
- `v86_64` was not needed and was not run for this spike; there is no failure
  to report for it.

## 7. Failures and measurement pitfalls

1. **Release bundle device plugins.** The first run failed before boot because
   `libv86.js` lazily fetches `build/v86-ne2k.js` and `build/v86-sb16.js` for
   the default NIC and sound card. This is configuration, not a v64 defect.
   The harness sets `net_device: { type: "none" }` and
   `audio_device: "none"`; networking and audio are out of scope.
2. **A harness bug made early boot numbers invalid.** The page initially
   exposed the whole emulator object in `window.v64.state()`; Playwright then
   serialized that object graph on every poll and boot appeared to take
   ~260 s. Keeping the emulator in a closure gave the reported 52.2 s. The
   ~260 s figures from those intermediate runs are not v64 performance and are
   not used here.
3. **BusyBox `date +%s%N` is unsupported**, so an in-guest nanosecond timer was
   not used. The loop is timed by `send_timed` (host serial write → last marker
   byte) and cross-checked against the guest's `time`.
4. **Serial log starts at ISOLINUX**, not at the reset vector: Alpine's virt
   kernel did not emit its early kernel log on `ttyS0` in this configuration.
   Login and the proof are complete; the boot screen is visible on VGA.
5. The 90 s Stage 0 login criterion passes at 52.2 s, but on a shared host the
   margin is not large. A CI budget needs a declared threshold and a machine
   class, not a hardcoded 53 s.

## 8. Limits

- Text-mode VGA only. No graphical desktop, framebuffer app, GPU, WebGPU or
  audio. The canvas proof covers the adapter's text renderer.
- One guest CPU, 512 MiB, no networking, no persistence, no snapshot/restore,
  no SDK integration, no input forwarding tests.
- No Windows, DOS, 32-bit guest or arbitrary-image test. The gate is exactly
  "Alpine x86_64 boots and proves long mode".
- v64 is a young fork with one visible maintainer. This pins one commit and
  one ISO; it is not a compatibility or security review.
- The ISO is downloaded, not committed. Alpine's licensing and trademarks
  apply; the BIOS is SeaBIOS/SeaVGABIOS (LGPLv3); v64 is BSD-2-Clause. The
  experiment preserves v64's licence and does not vendor its source.

## 9. What Stage 1 integration requires

1. A `v64` adapter behind the `Machine` contract: lifecycle
   (`created → booting → running → stopping → stopped | failed`), serial
   console pump and `exec`, canvas display plus keyboard/mouse, `resize`,
   honest `stats`, `stop`. No SDK or `packages/core` changes were made in this
   spike.
2. A pinned image manifest (ISO or kernel/initrd/disk), checksum policy,
   Range loader and a local/remote hosting story. Do not allow arbitrary URLs
   by default.
3. A boot budget and a browser test under `tests/browser/` with the same
   x86_64/checksum gate; keep this experiment as the independent reproduction.
4. Snapshot/restore and persistence tests (the research Stage 0 criteria),
   plus a text-mode and a graphical-display test. This spike does neither.
5. COOP/COEP and worker/parallel decision for more than one CPU. Single-core
   works without SharedArrayBuffer; parallel mode needs isolation and a
   worker-hosted v64.
6. Security work: untrusted images are a large device-model attack surface;
   no ambient network, image allowlist, CSP, and a clear statement that the
   wasm sandbox is the boundary.
7. Licensing/notice audit for v64, the BIOS and any shipped image, and a
   capability report that distinguishes x86_64 Linux from any Windows claim.

The CPU question is answered for this configuration. The remaining risk is
not "can x86-64 execute in the browser"; it is boot cost, graphics, Windows
drivers and integration.

## 10. Reproduce

See `experiments/v64/README.md` for prerequisites and exact commands. The
short version:

```sh
pnpm install
pnpm setup:v64
pnpm test:v64
```

A failed assertion exits non-zero and writes `"gate": "failed"` with the
failure and serial tail to `experiments/v64/results/latest.json`.

## 11. SDK MVP built on this spike

`packages/v64/` (`@wirtualize/webmachine-v64`) turns the experiment into a
tested backend package without changing the spike or `packages/core`:

- `V64Machine.boot(spec)` / `start()` / `stop()`, state and honest
  `capabilities` (x86_64, full-system emulation, one CPU, text VGA, no
  persistence/network/snapshot/PTY).
- A 256 KiB serial replay buffer, `onOutput`, `write`, `getSerial`.
- `exec(file, args)` over the serial shell with random begin/end markers,
  parsed output and exit status, chronological serialisation, and rejection on
  timeout or emulator error. stderr is merged into stdout; there is no stdin.
- `stats()` with load/start/login/shell/boot timings, `screenshot()` and
  `frame()` from the live canvas, and raw keyboard pass-through helpers.
- A package harness and server that reuse `experiments/v64/server.mjs` for the
  pinned build, BIOS, `/meta.json` and Range-streamed ISO.

Commands:

```sh
pnpm install
pnpm setup:v64 -- --no-iso     # reuse a verified cache; plain setup:v64 if absent
pnpm build
pnpm test:v64-sdk
```

The proof boots the same pinned Alpine 3.24 x86_64 ISO in headless Chromium,
calls the package API, and fails unless:

- `exec("uname", ["-m"])` returns exactly `x86_64`;
- `exec("sh", ["-c", "echo X86-$((6*7))"])` returns exactly `X86-42`;
- `exec("sh", ["-c", "exit 7"])` returns exit status 7;
- `onOutput`/`write`/`getSerial` observe a guest-computed console marker;
- the VGA text canvas is non-blank (1024×768, 29 199 lit pixels, 4 colours);
- the ISO is streamed with HTTP Range (656 `206` responses, 0 whole-file);
- the SDK boot is inside the declared 180 s budget; and
- `stop()` reaches the stopped state.

Measured SDK boot on the shared development host was **69.1–77.0 s across four
runs** (page 69.3–77.2 s; login prompt 68.6–76.6 s; login → shell 0.38–0.83 s).
The original spike's 52.2 s is the same emulator/ISO/Chromium shape on an idle
host, not a guarantee; host load moved the number. `exec(uname)` took
0.43–0.86 s, the arithmetic call 0.10–0.26 s, and `exit 7` 0.07–0.12 s.
Evidence is committed under `packages/v64/results/`.

This is still one CPU, text-mode VGA, a read-only live ISO, no networking,
audio, persistence, snapshot or graphical desktop. It is not a Windows/DOS
claim and not yet the shared `Machine` contract. See `packages/v64/README.md`
for the exact API, limits and artifact hashes.
