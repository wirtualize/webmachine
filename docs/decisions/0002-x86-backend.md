# ADR-0002: v64 as the planned x86 / x86-64 full-system backend

- Status: accepted for Stage 1 (boot spike verified; Stage 1 SDK MVP implemented
  in `packages/v64/` on `feat/v64-sdk`, not yet integrated into the shared
  `Machine` contract)
- Date: 2026-11-28
- Evidence: `docs/research/x86-strategy.md`, `docs/research/v64-spike.md`

## Context

WebMachine needs x86 compatibility for DOS-era software, 32-bit Windows and
eventually 64-bit Windows. This is a different problem from Unkernel's
aarch64 Linux userspace: Windows requires a full-system machine (firmware,
kernel, drivers, devices).

The 2026 research measured three credible paths on this host:

| Option | Result |
| --- | --- |
| v64 (v86 fork, long mode) | Alpine 3.24 x86_64 2-core gate passed (login 67.7 s); v64 Alpine 3.19 ISO login 42.7 s; 20k shell loop 1.505 s; claims Windows 8.1 x64 + D3D9–11 via paravirtual SVGA/WebGPU (not independently verified) |
| v86_64 (focused long-mode fork) | Alpine 3.19 boot 46 s; 634 MIPS 64-bit JIT, 807 MIPS 32-bit; 20k loop 1.839 s; one CPU |
| QEMU-wasm | Alpine x86_64 boot 56.4 s; 20k loop 28.3 s; experimental TCG, GPL |
| Aero | Not the long-mode translator described in the brief; no license; JIT not the validated path; far too slow |

Writing a new x86-64 decoder/MMU/JIT would duplicate mature work and start
behind. The browser-native constraint affects graphics more than the CPU:
DXVK/VKD3D need Vulkan, which browsers do not expose; the credible path is a
paravirtual GPU with a Windows driver targeting WebGPU.

## Decision

Adopt **v64** as the planned full-system x86/x86-64 backend, behind the
existing `Machine` contract as `backend: "v64"`, with **v86_64** as a fallback
and upstream v86 for legacy 32-bit images. Do not build a new x86 CPU/JIT.

Keep the execution models separate:

- **Unkernel**: fast aarch64 Linux, the default and current production path.
- **v64**: full-system x86/x86-64 (DOS, Windows, arbitrary x86 OSes).
- **box64 inside Unkernel**: x86-64 Linux user binaries, layered translation;
  evaluate only after measuring whether it is the bottleneck.

Integration rules:

1. Pin a v64 commit (research: `bc033e2`); vendor build artifacts with hashes,
   never an unpinned moving branch.
2. BSD-2-Clause obligations: preserve copyright/license notices; the adapter
   is ours, the emulator is not.
3. Boot images are user-supplied or downloaded with checksums; do not commit
   copyrighted OS images.
4. A separate `tests/browser/x86-boot.spec.ts` gate: Alpine x86_64 login,
   `uname -m`, checksum command, non-black canvas, declared time budget.
5. Graphics stays decoupled from the CPU gate. A Windows 8.1 x64 + WebGPU
   proof is a later, decisive gate, not a prerequisite for the Linux MVP.

## Consequences

Positive: a real 64-bit x86 path with an existing JIT and device model; likely
32-bit regression coverage from v86; Windows/gaming story becomes testable.

Negative: 40–70 s boots today (full-system BIOS/kernel, not a unikernel); the
forks are young and mostly single-maintainer; Windows graphics depends on a
driver and WebGPU work that does not exist yet; two very different backends
must share one honest capability model.

## Immediate next step

Stage 1 MVP: ~~a `v64` adapter and a browser page that boots Alpine x86_64 from
a downloaded ISO, exposes serial console + canvas, and passes the x86 boot
test~~ **done** — `packages/v64/` (`@wirtualize/webmachine-v64`) on branch
`feat/v64-sdk`: `V64Machine` lifecycle, serial console with replay, honest
serial-shell `exec` with parsed exit statuses, stats, PNG/canvas access, a
harness reusing the pinned spike server, a Playwright proof
(`pnpm test:v64-sdk`) and committed evidence under `packages/v64/results/`.

What remains before this becomes the `backend: "v64"` of the shared contract:
move the adapter behind `packages/core`'s `Machine` API without weakening the
Unkernel path; image manifest/checksum policy and a hosting story beyond the
experiment server; a second, non-Alpine image test; SMP/worker mode; and
snapshot/persistence work. Do not touch the Unkernel path except for shared
lifecycle code.
