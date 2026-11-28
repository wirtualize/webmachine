# ADR-0001: Unkernel as the initial execution backend

- Status: accepted
- Date: 2026-11-28

## Context

WebMachine needs a real, local Linux environment in a browser as its first
milestone. Full-system x86 emulation (v86, Aero, QEMU-in-wasm) can boot Linux
but pays for emulating a PC, firmware and devices, and 64-bit support is
immature. A browser-native design should avoid emulating hardware that the
browser can replace.

Unkernel is “a real Linux kernel, compiled to WebAssembly”, with a real MMU,
scheduler, ext4, TCP/IP, 9p, cgroups and namespaces. Only aarch64 userspace is
emulated (with a JIT). Its SDK is MIT; the kernel bundle is GPL-2.0. It boots
Alpine to a shell in well under a second and ships a zero-dependency
TypeScript SDK for browsers and Node.

## Decision

Use Unkernel as the initial execution backend via its published npm package,
pinned to an exact version. Do not vendor or fork it yet. Wrap it in
`@wirtualize/webmachine` so lifecycle, persistence, console and capabilities
are owned by WebMachine, and a second backend can be added without changing
applications.

Licensing: the SDK is consumed as MIT software; the compiled kernel is a
separate GPL-2.0 artifact distributed by the upstream npm package. We preserve
notices, do not relicense it, and document the boundary. If WebMachine later
modifies the kernel, the fork will be published with source under GPL-2.0.

## Evidence

- Node probe: Linux 7.3.4 aarch64, shell, `MARKER-42`, poweroff; 23 ms wasm
  compile.
- Chromium E2E: Alpine 3.24, `exec`, interactive terminal, persistence across
  reload; boot ~130 ms, page→running ~420 ms.
- JIT benchmark: 1.49× over interpreter on a 20k-iteration shell loop.
- Upstream tests and docs inspected in a shallow clone; SDK API/type surface
  read from `dist/*.d.mts`, not only documentation.

## Alternatives considered

- **v86**: mature x86-to-wasm JIT, but full-system PC emulation, 32-bit focus,
  slower boot, and a different device model. Retained as the likely Phase 4
  backend for x86/DOS-era software.
- **Aero**: x86-64-to-wasm, promising but less mature and not proven to boot a
  general Linux/Windows stack.
- **QEMU TCG in wasm**: large, slow, and constrained by wasm codegen; high
  integration cost for the first milestone.
- **Build a new aarch64 emulator/kernel port**: redundant; upstream already
  implements and validates the hard parts.

## Consequences

Positive: fastest path to a genuine Linux machine; Linux semantics for free;
small integration surface; upstream maintains the kernel/emulator.

Negative: aarch64 userspace only; dependency on upstream API and release
cadence; GPL kernel artifact must be handled carefully; no x86 compatibility
yet; worker/SMP still experimental upstream.

## Follow-up

- Track upstream releases; upgrade only with the full test suite and benchmark.
- Keep the backend contract honest; add x86 as a separate backend rather than
  contorting this one.
- Revisit vendoring/forking if upstream stalls, API churn breaks us, or we need
  kernel changes (e.g. a WebGPU or OPFS device).
