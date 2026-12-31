# ADR-0014: a committed patch set on the pinned v64, starting with a non-legacy HPET

- Status: accepted
- Date: 2026-12-23
- Related: [ADR-0002](0002-x86-backend.md), `patches/v64/`,
  `experiments/windows/nano11/FAT-MEDIA.md` (2026-12-04)

## Context

`pnpm setup:v64` built upstream v64 at
`bc033e209fe7add85f6f66a0b29d8c23ea896eeb` unmodified. Windows 11 24H2/25H2
bugchecks 0x5C on that build. The fix existed only in a hand-patched cache and
in a patch that also carried heavy diagnostics, so nobody else got it.

v64's HPET advertised the legacy replacement route (GCAP_ID bit 15). When a
guest enables it (LEG_RT_CNF), the HPET specification puts timer 0 on IRQ 0 of
the 8259 and on **input 2** of the I/O APIC. v64 calls `device_raise_irq(0)`,
which drives the 8259 and I/O APIC **input 0**, and its MADT declares no
IRQ0 → GSI2 interrupt source override. Linux reads that MADT and is satisfied
with input 0. Windows 11 25H2 takes the legacy route and never sees its clock
timer's phase-0 interrupt.

The research note records that only the 8259 received the interrupt. That
wording is wrong: `device_raise_irq` (`src/rust/cpu/cpu.rs`) raises both
controllers when ACPI is on, and an unpatched Linux guest counts its legacy HPET
ticks on `IO-APIC 0-edge` (measured below; the legacy route cuts the PIT off
IRQ 0). That the HAL waits on input 2 is **inferred** from the specification;
the I/O APIC redirection table of the hung guest was not recorded.

## Options

### A. Do not advertise the legacy route (shipped)

GCAP_ID bit 15 reads 0 and LEG_RT_CNF is read-only 0. About 20 lines in
`src/hpet.js`. A guest then gives the HPET an I/O APIC input from
Tn_INT_ROUTE_CAP (20-23) or an FSB message, and the PIT and RTC keep IRQ 0
and IRQ 8.

- Measured on Windows: 25H2 passes `HalpTimerInitializeClock` (it was not
  followed to OOBE or the desktop); a 6-minute Windows 10 LTSC control showed
  no bugcheck.
- Blast radius: Q35 machines only, since no other machine has an HPET.
- Cost: less faithful than ICH9, which does advertise the route. A guest that
  *requires* it cannot have it. v64 always has a PIT, so none of the measured
  guests does.

### B. Implement the legacy route as QEMU does

QEMU's `hpet.c` quotes the specification (IRQ0 non-APIC, IRQ2 I/O APIC), its
`ioapic.c` moves ISA IRQ 0 to pin 2 for every source including the PIT, and its
MADT carries the matching interrupt source override.

- More faithful, and the right shape for an upstream fix.
- It moves the PIT's I/O APIC input for **every** ACPI guest, i440fx included,
  and touches Rust interrupt routing, the MADT builder and the HPET together.
  An HPET-only change to input 2 without the override would break a guest that
  follows the MADT (Linux's legacy HPET clockevent).
- Not implemented or measured here. It might also not be enough: nothing has
  shown that the HAL is otherwise satisfied by v64's legacy path.

We ship A: it is small, confined to the device that is wrong, and it is the
variant that has been measured with the guest that needed it. B remains open if
a guest needs the legacy route.

## Effect on Linux (measured)

`packages/v64/test/hpet-linux.mjs` boots Alpine 3.24 virt with the unpatched and
the patched `libv86.js` (the only artifact that differs; `v86.wasm` is
byte-identical) on Q35 + ACPI, one pair at a time. Raw data:
`packages/v64/results/hpet-linux.json`.

| Guest (Q35) | unpatched | patched |
| --- | --- | --- |
| `ACPI: HPET id` | `0x8086a201` | `0x80862201` |
| current / available clocksource | `tsc` / `tsc hpet acpi_pm` | the same |
| early ticks on `IO-APIC 0-edge timer` | 686 (from the HPET, legacy route) | 681-687 (from the PIT) |
| per-CPU event device | `HPET-MSI … hpet2` | `HPET-MSI … hpet0` |
| RTC alarm | emulated by the HPET (`hpet irqs`) | the RTC's own IRQ 8 |
| `unstable`, stall or IO-APIC errors in `dmesg` | none | none |

A wake alarm set three seconds out through `/sys/class/rtc/rtc0/wakealarm`
(one pair) fires on both: IRQ 8 goes 1 → 172 with the HPET emulating the RTC,
0 → 1 with the RTC's own alarm.

Boot to shell, each arm's runs as min / median / max:

| Boot | pairs, load | unpatched | patched |
| --- | --- | --- | --- |
| Q35, wall | 4, 3-9 | 130 / 148 / 183 s | 135 / 149 / 159 s |
| Q35, renderer CPU | 4, 3-9 | 293 / 328 / 385 s | 317 / 322 / 339 s |
| i440fx, wall (no HPET) | 3, 4-5 | 110 / 119 / 124 s | 114 / 118 / 136 s |
| i440fx, renderer CPU (no HPET) | 3, 4-5 | 272 / 287 / 298 s | 278 / 286 / 318 s |

Patched minus unpatched within a Q35 pair was −40, +2, −4 and +26 s. The i440fx
rows come from `results/hpet-linux-loaded.json`, an earlier run of the same
script without the alarm probe; its Q35 pairs saw load 5-26 with the two halves
unmatched (154-459 s) and are not used here.

The host was shared (a Windows guest ran throughout), so wall time follows load.
CPU time is the emulating renderer's. The i440fx machine has no HPET, so both
arms execute identical code there; its spread is the noise floor of an A/A
comparison, and the Q35 differences are inside it. No speed-up or slow-down is
claimed.

`pnpm test:v64-sdk` and `pnpm test:v64-demo` (i440fx and OVMF/Q35) pass on the
patched build.

## Policy for carried patches

- **Where:** `patches/v64/NNNN-name.patch`, applied in name order to the exact
  pin by `scripts/fetch-v64.mjs`. Anything opt-in lives in
  `patches/v64/diagnostics/` and is never in a default build.
- **What each needs:** a header with the reason, evidence, upstream pin,
  licence, upstream status and drop condition; and, for a behaviour change, a
  test that fails on the unpatched pin (`packages/v64/test/hpet-patch.test.mjs`).
- **Scope:** one defect per patch, the smallest change that fixes it, no
  diagnostics mixed in, upstream copyright notices untouched.
- **Determinism:** a patch applies exactly or the setup fails. No fuzz, no
  "already applied" guessing. The cache is compared by content with pin +
  series and rebuilt on any difference.
- **Provenance:** names and SHA-256 go into `artifacts.json` and the staged
  `manifest.json`; the CI cache key hashes the series.
- **Bumping the pin** is its own change: apply the series to the new commit,
  drop a patch whose test passes without it, rebase the rest by hand, rerun the
  x86 gates.
- **Upstreaming** is preferred to carrying. Opening an upstream issue or pull
  request needs a person's explicit go-ahead; none has been opened.

## Upstream status (checked 2026-12-23)

`master` at `469a91b9c9fdedb82e3e62a8de740ac2d884ae48` (2026-12-22) is 107
commits past the pin. `src/hpet.js`, `device_raise_irq` and the MADT builder are
unchanged, so upstream has not changed the HPET routing. Its `hpet.js` comment
says Windows takes the clock interrupt from timer 0's FSB message; the 25H2
measurement shows the legacy route instead (Tn_CONF without FSB_EN). The pin is
not bumped.

## Consequences

- Every `pnpm setup:v64` build now has the fix; `libv86.js` differs from the
  unpatched pin, `v86.wasm` does not.
- A machine state saved by an unpatched build with LEG_RT_CNF set would be
  restored with the route still on. The SDK now has snapshots (ADR-0018), but
  they pin the wasm/plugins/firmware digests, not `libv86.js`; the patched
  default build is what the lab loads.
- We own a diff against upstream until B or an upstream fix replaces it.
