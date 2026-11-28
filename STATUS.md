# STATUS — 2026-11-28

## Where the project stands

A real Linux machine boots and runs inside Chromium, locally, with no server
execution. Alpine 3.24 userspace boots in roughly one second, accepts terminal
input, runs unmodified aarch64 binaries, and keeps files across a page reload.

This is a working Phase 1 foundation, not a compatibility claim beyond what
the tests cover.

## Verified functionality

| Capability | Evidence |
| --- | --- |
| Linux 7.3 kernel boots in Node and Chromium | `packages/core/test/machine.test.ts`, `tests/browser/boot.spec.ts` |
| Alpine 3.24 distro boots; `id -u` = 1000 | Playwright “boots a distribution and runs its userspace” |
| Interactive terminal (xterm, input, resize) | Playwright “accepts interactive terminal input” |
| Programmatic `exec`, console replay, stats | Node + browser tests |
| Persistent disk across full reload | Playwright “persists guest files across a page reload” |
| Framebuffer + evdev input, real 60 fps guest game | Playwright “runs a graphical guest program on the framebuffer” |
| Kernel in a Web Worker on a cross-origin isolated page | Playwright “runs the kernel in a worker…” |
| Symmetric multiprocessing, 2 CPUs | Playwright “boots a symmetric multiprocessing machine” (`nproc` = 2, `stats().cpus` = 2) |
| Guest audio through Web Audio | Playwright checks `glimmer` opened the PCM (22 050 Hz, stereo) and played |
| Real HTTP from the guest through a Wisp relay | Playwright “reaches the network through an opt-in Wisp proxy” (`example.com`, DHCP `10.0.2.15`) |
| Network is off unless requested | same test asserts no `eth0` without the option |
| One tab owns the persistent disk | Playwright “keeps the persistent disk to one tab” |
| Snapshot and restore (same session, no persistent disk) | Node test “snapshots and restores a machine” (134 MB in 13 ms; restore 52 ms) |
| JIT vs interpreter | `bench/results/*.json` |
| Support detection and clear boot failure | `checkSupport()` gate in `WebMachine.start()` |
| v64 x86-64 SDK backend boots Alpine and execs through `V64Machine` | `pnpm test:v64-sdk`; `packages/v64/results/latest.json` |

### Measurements

Development host, Chromium 159.0.8154.6, 256 MiB guest, Alpine, median of 3
fresh pages (`tests/bench/boot.mjs`, 20 000-iteration shell loop):

| Metric | JIT | Interpreter |
| --- | --- | --- |
| SDK boot (createKernel → running) | 129.9 ms | 130.3 ms |
| Page load → running | 422 ms | 425 ms |
| 20 000 shell loop iterations | 1612 ms | 2398 ms |
| Throughput | 12 405 iter/s | 8 341 iter/s |
| SMP 2-CPU boot (SMP kernel, worker) | 155 ms | — |
| 2× 20k shell loops, 1 CPU serial | 3064 ms | — |
| 2× 20k shell loops, 2 CPUs parallel | 2263 ms | 1.35× (68% of ideal) |
| v64 x86_64 spike: emulator start → login | 52.2–52.4 s | — |
| v64 x86_64 spike: 20k shell loop | 1.84–1.86 s | — |
| v64 x86_64 SDK: boot → serial shell | 69.1–77.0 s (shared host, four runs) | — |
| v64 x86_64 SDK: `exec(uname -m)` / arithmetic | 0.43–0.86 s / 0.10–0.26 s | — |

JIT gives 1.49× on the single-CPU workload. Two guest CPUs run two shell loops
1.35× faster than one CPU runs them serially; this is a process-level
parallel workload, not a linear CPU benchmark. The 2-CPU single-thread loop
takes 1777 ms, i.e. SMP boots and worker transport have a cost. These numbers
are workload- and host-specific; both harnesses verify computed results and
fail otherwise.

### Experimental x86-64 spike and SDK MVP (verified; not in `packages/core`)

`experiments/v64/` boots the pinned v64 (`bc033e2`) release build with the
official Alpine 3.24.0 virt x86_64 ISO in headless Chromium. The gate passed on
2026-11-28 and was independently rerun on merge: `uname -m` = `x86_64`,
`LONG_BIT` = 64, `/proc/cpuinfo` has `lm`, `$((6*7))` = 42, the expected
SHA-256 matched, the VGA text canvas had ~40k lit pixels, and the ISO was
streamed with 656 HTTP `206` responses (0 whole-file fetches). Measured login
52.2–52.4 s after emulator start and 20k shell loop 1.84–1.86 s.

`packages/v64/` (`@wirtualize/webmachine-v64`, branch `feat/v64-sdk`) now wraps
that spike in a real SDK package: `V64Machine.boot/start/stop`, a 256 KiB serial
replay buffer, `onOutput`/`write`, serial-shell `exec` with random begin/end
markers and parsed exit statuses, `stats()`, canvas PNG/frame access, and honest
capabilities. Its Playwright proof (`pnpm test:v64-sdk`) booted the same ISO on
2026-11-28, returned exactly `x86_64` from `exec("uname", ["-m"])` and `X86-42`
from `exec("sh", ["-c", "echo X86-$((6*7))"])`, parsed `exit 7`, observed a
guest-computed console marker, measured a 1024×768 VGA canvas with 29 199 lit
pixels and 4 colours, and streamed the ISO with 656 `206` responses. SDK boot
was 69.1–75.9 s on the shared host; the 52 s spike number is not a guarantee.
Evidence: `packages/v64/results/`.

Limits: one guest CPU, text-mode VGA only, read-only live ISO, no persistence,
network, audio, snapshot, PTY, graphical desktop or Windows/DOS claim. It is not
yet behind the shared `Machine` contract. See `packages/v64/README.md`,
`docs/research/v64-spike.md` and `experiments/v64/README.md`.

## Implemented

- pnpm monorepo: `@wirtualize/webmachine` SDK, `@wirtualize/webmachine-web`
  demo, `@wirtualize/webmachine-cli` (`wm`).
- Unkernel backend pinned to `0.2.0-261127-3b71fa5`.
- Lifecycle, states, events, output buffering, clean shutdown, `exec`,
  `spawn`, `sync`, `stats`, and in-session `snapshot` / `WebMachine.restore`.
- IndexedDB data disk with bundled template; reset-disk action.
- Vite demo with cross-origin isolation, Alpine auto-detection, restart and
  disk reset, live status bar.
- Framebuffer view with automatic tab switching, 60 fps canvas rendering,
  keyboard/mouse/wheel forwarding, and a one-click `glimmer` demo.
- Web Audio sink (`createAudioOut`), autoplay gesture handling, live audio
  state in the status bar; `glimmer` plays through it.
- Opt-in guest networking through a Wisp WebSocket relay, with Linux DHCP and
  DNS; a local test relay runs under Playwright.
- One-tab IndexedDB lock (Web Locks, BroadcastChannel fallback) held for the
  machine's lifetime; the second tab boots with an in-memory disk and an
  explicit notice. Persistence status is verified against the actual store.
- SMP: a `cpus` option, SMP-kernel asset detection, worker-mode requirement
  enforced, and a 2-CPU browser test.
- Experimental `@wirtualize/webmachine-v64`: full-system x86-64 boot, serial
  console/replay, honest serial-shell `exec`, stats, VGA PNG/frame access,
  harness/server reuse and a Playwright proof. Not in `packages/core`.
- Playwright browser tests, Node integration tests, benchmark harness.
- Governance docs, ADR-0001 and ADR-0002.

## Known limitations

- The production backend is still only aarch64 Unkernel. The x86-64 v64
  backend is a separate Stage 1 MVP: one CPU, text-mode VGA, read-only live ISO,
  serial-shell `exec` (no stdin/PTY, stderr merged), no persistence, network,
  audio, snapshot or graphical desktop. No Windows/DOS support is claimed.
- Networking requires an external Wisp relay and has Wisp's limits: no
  half-close, placeholder DNS addresses, no IPv6/UDP/inbound connections. The
  bundled test relay is development-only and must not be exposed publicly.
- Audio playback is implemented but only verified for one guest program;
  capture/microphone and multi-stream mixing are not supported. The display
  path is a 2D framebuffer, not WebGPU or virgl yet.
- SMP is verified with 2 CPUs and the release SMP kernel; more CPUs are
  untested. The measured parallel speedup is 1.35× (68% of ideal) on two
  shell loops; SMP adds boot time and worker transport overhead.
- Snapshots are same-session only, are not surfaced in the UI, and cannot be
  combined with the persistent disk yet (disk identity must match).
- Boot time measured only in Chromium. Firefox could not be launched on this
  host (missing GTK system libraries, no sudo); Safari is not available. This
  is a validation gap, not a known product failure.
- Snapshot/restore is available in the SDK but not surfaced or tested in the
  browser demo.
- Persistence is IndexedDB only; quota/eviction behavior is reported by the
  backend but not yet stress-tested.
- Alpine/Debian images are not committed; the demo falls back to the base
  shell without them.
- The `wm` CLI is intentionally minimal.

## Active work

- Both research tracks are complete and committed:
  `docs/research/unkernel.md`, `docs/research/x86-strategy.md`, and ADR-0002.
- Next implementation (in priority order):
  1. ~~v64 x86-64 SDK backend MVP~~ **done** on `feat/v64-sdk`:
     `packages/v64/` boots Alpine x86_64 and passes `pnpm test:v64-sdk`.
     The proof and evidence are committed; it is not yet in `packages/core`.
  2. Move the v64 adapter behind the shared `Machine` contract without
     weakening Unkernel; add an image manifest/checksum policy and a second
     non-Alpine image test. See ADR-0002.
  3. Snapshot/restore in the UI, including persistent-disk identity.
  4. `.wmi` portable image manifest + `wm image` tooling.
  5. Firefox/Safari validation on a host with the required libraries.
  6. Parallel SMP benchmark (2 CPUs) rather than the current single-thread loop.

## Branches and worktrees

- `main`: integration branch, this state.
- `feat/v64-backend`: merged into `main` at `0525265` after an independent
  rerun; its worktree was removed. The experiment remains in
  `experiments/v64/`.
- `feat/v64-sdk`: the `packages/v64` SDK MVP and its proof. Not merged; no
  `packages/core` or app changes.

## Blockers

None that prevent progress. Real blockers for later phases (not yet reached):
no native virtualization extensions, no unrestricted TCP, no arbitrary host
code generation. These are design constraints, not defects.

## How to resume

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm exec playwright install chromium   # once
pnpm setup                              # optional Alpine image
pnpm test:browser
pnpm bench
```

Then pick the first unchecked item in `ROADMAP.md` Phase 1 and update this
file with measured results.
