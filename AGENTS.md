# AGENTS.md — engineering instructions

This file is the persistent operating manual for every agent working on
Wirtualize WebMachine. Read it, `ARCHITECTURE.md`, `STATUS.md` and the relevant
ADR before changing code. Update `STATUS.md` when you finish a unit of work.

## Mission

Build a general-purpose, browser-native virtualization platform. Real
execution beats architectural speculation. Compatibility targets (Linux,
Windows, x86, games) are goals, not constraints on the design.

Non-negotiables:

- Do not present mocks, stubs or simulations as working functionality.
- Do not claim compatibility or performance that was not measured.
- Do not weaken, skip or delete tests to make a change pass.
- Do not commit credentials, tokens, private keys or large generated images.
- Preserve upstream copyright notices and license obligations.

## Repository layout

```
apps/web                 browser demo (Vite + xterm + WebGPU presenter)
packages/core            @wirtualize/webmachine SDK and Unkernel adapter
packages/v64             experimental @wirtualize/webmachine-v64 x86-64 SDK
packages/runtime         unified lifecycle over Unkernel and v64
packages/cli             `wm` CLI
experiments/v64          pinned v64 boot spike (assets are gitignored)
tests/browser            Playwright end-to-end tests (Chromium + WebGPU)
tests/bench              reproducible boot/SMP/display benchmarks
bench/results            committed measurement history
docs/decisions           architecture decision records
docs/research            upstream research reports
scripts                  setup, image staging and WebGPU probes
```

The primary integration branch is `main`. Feature work uses
`feat/<topic>`, `perf/<topic>`, `fix/<topic>`, `research/<topic>`.

## Development workflow

```bash
pnpm install
pnpm build          # tsc for packages; Vite build for the app
pnpm typecheck
pnpm test           # Node integration tests (real Linux boot)
pnpm pack:check     # npm tarball report + clean-room offline install proof
pnpm check:syntax   # parse-check scripts/*.mjs, benchmarks, experiments
pnpm test:browser   # Playwright (requires Chromium; WM_TEST_PORT/WM_WISP_PORT isolate runs)
pnpm test:cross-browser # Firefox + WebKit boot/diagnostics/multi-machine/shared-folder gates
pnpm setup          # fetch Alpine image (optional, 4 MB, gitignored)
pnpm setup:debian   # fetch Debian image for guest GL / Wine experiments
pnpm setup:smp      # fetch the SMP kernel
pnpm setup:v64      # build pinned v64 + verified Alpine x86_64 ISO
pnpm setup:v64-demo # stage assets into apps/web/public/v64 (gitignored)
pnpm test:v64-sdk   # x86-64 SDK proof (about 60-90 s boot)
pnpm test:v64-demo  # /v64.html browser lab proof (needs staged assets)
pnpm setup:android # fetch pinned Android aarch64 userspace (Termux + AOSP bionic)
pnpm test:android-userspace # bionic linker/libs/toybox inside the ARM64 guest
pnpm test:gl        # optional Debian guest OpenGL/virgl gate (~1.3 min + network)
pnpm test:wine      # Debian Wine smoke gate (native arm64 + Box64 x86-64, ~12 min)
pnpm test:fex --fresh --disk 8  # Hangover/ARM64EC gate (~10 min; 8 GiB disk required)
pnpm test:wine32    # 32-bit Hangover gate (i386 PE via wowbox64, ~10 min; --disk 8)
pnpm test:wine-gui  # real 32-bit PuTTY window under Hangover (needs the wine32 disk)
pnpm test:wine32-d3d9  # i386 D3D9 frame under Hangover/Box64 (needs the wine32 disk)
pnpm test:wine32-virgl  # i386 D3D9 over browser virgl (~20 min first run, then profile reuse)
pnpm test:d3d9 --reuse --disk 8  # wined3d D3D9 device + pixel frame (~1 min after a warm disk)
pnpm test:d3d9-virgl  # D3D9 over the browser guest's virgl (~40 s warm; persistent profile)
pnpm bench          # browser benchmark; writes bench/results/*.json
pnpm bench:smp      # parallel speedup on two guest CPUs
pnpm bench:display  # 2D vs WebGPU presentation, byte-verified
pnpm bench:snapshot # raw vs gzip snapshot size/time, base shell (--alpine if staged)
pnpm test:webgpu    # WebGPU presenter/fallback gate (SwiftShader flags)
```

Before committing: `pnpm build && pnpm typecheck && pnpm test`, and
`pnpm test:browser` for anything touching the app, backend adapter or
browser-facing SDK. Benchmarks must check their own results (no hardcoded
timings).

## Parallel work

- Use Git worktrees for substantial independent implementation:
  `git worktree add ../webmachine-<topic> -b feat/<topic>`.
- Give each agent exclusive ownership of files or directories. Never let two
  implementation agents edit the same file concurrently.
- Research agents write only under `docs/research/`.
- Review important changes with an independent agent before integration.
- Integrate only after the owning worktree's tests pass on the integration
  branch.
- Remove worktrees with `git worktree remove` after merging.

## Backend contract

`WebMachine` in `packages/core/src/machine.ts` is the stable SDK. The current
backend is Unkernel. New backends must implement the same lifecycle
(`boot`, `write`, `resize`, `exec`, `spawn`, `sync`, `stats`, `snapshot`,
`stop`), emit the same state/output/progress events and report honest
capabilities. Do not add abstraction layers that no implementation uses;
extend the contract when a second backend needs it.

## Browser constraints (verified)

- JSPI is required by Unkernel (`WebAssembly.Suspending`); check with
  `checkSupport()`.
- Cross-origin isolation (COOP/COEP) is required for SharedArrayBuffer,
  worker SMP and some transports. The dev server sets the headers.
- No native code generation, signals, arbitrary TCP or host filesystem.
- WASM linear memory is bounded; memory is fixed at boot.
- Persistence uses IndexedDB and OPFS when available; feature-detect both and
  report the backend (the shared folder prefers OPFS, ADR-0010).
- Never assume a browser feature; feature-detect and degrade explicitly.

## Commits and pushes

- Small, atomic commits with descriptive messages.
- Push feature branches when useful; push `main` after validation.
- Never force-push published history without explicit authorization.
- Do not push known-broken changes to `main`.
- If a push fails, preserve local commits and report the blocker precisely.

## Definition of done for a change

1. Implements the described behavior (not a placeholder).
2. Has a test that would fail without it, or a measured benchmark.
3. Passes typecheck, unit/integration and browser tests where relevant.
4. Documents limitations and provenance.
5. Updates `STATUS.md` and, for architectural choices, adds an ADR.
