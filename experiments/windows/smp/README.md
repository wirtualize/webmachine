# Two vCPUs on the installed Windows 10 LTSC guest

The installed Windows 10 Enterprise LTSC 2021 profile
(`/home/agent/wm-profiles/win-final`, 5.2 GiB, outside git) was installed and
every earlier run used **one** emulated vCPU, because 2+ cores stall the Alpine
ISOLINUX ISO path. This directory holds two experiments on the *same* installed
disk: the earlier `?cpus=2` run through v64's cooperative interpreter, and the
follow-up `?cpus=2&smpjit=1` run with v64's multicore JIT, which signs in as
`wm` and measures what the guest sees.

**Result (2026-11-30 02:27Z): a 2-vCPU Windows desktop with the multicore
JIT.** The page passed `smpJit: true` to `V64Machine`, the emulator reported
`cpu.get_jit_info().ir.enabled = 1` on two cooperative cores, and the lock
screen rendered at 6.4–7.1 min, the `wm` sign-in tile at 8.6 min, *Welcome* at
10.9 min and the Explorer desktop at **16.3 min**. No BSOD, reset or emulator
error. In the `wm` console `echo %NUMBER_OF_PROCESSORS%` printed **2**,
`wmic cpu` reported **2 cores / 2 logical processors**, `ipconfig` showed the
e1000 at `192.168.86.100/24` with gateway `192.168.86.1`, and
`curl http://example.com` returned the real page through Wisp. Task Manager
opened only in its “few details” view (“There are no running apps”); its full
Performance tab could not be reached through the PS/2 keyboard, so the CPU
count rests on the guest's own `echo`/`wmic` output and the emulator
diagnostics, not a Task Manager screenshot. Details:
[`results/2026-11-30T02-27-48Z-win-smp-jit-2cpu.json`](results/2026-11-30T02-27-48Z-win-smp-jit-2cpu.json).

**Earlier result (2026-11-30 01:21Z): no desktop with 2 vCPUs inside 62.6 min
without the JIT.** Both emulated CPUs were real and running — APIC ids 0 and 1,
both `runnable`, 13.33 B and 8.13 B retired instructions and tens of thousands
of IPIs — and the guest moved through the logo, spinner and black-with-spinner
phases without a crash, but no sign-in appeared before the run was stopped. The
measured cause was v64's multicore default: with `experimental_smp_jit` unset,
2+ cores run **cooperatively through the interpreter**, while 1 CPU uses the
JIT. That run predates `V64BootSpec.smpJit`; the follow-up above measures the
JIT path. Details:
[`results/2026-11-30T01-21-26Z-win-smp-2cpu.json`](results/2026-11-30T01-21-26Z-win-smp-2cpu.json).

## Configuration

| Field | Value |
| --- | --- |
| Page | `http://127.0.0.1:4190/windows.html?machine=q35&disk=40960&mem=2048&iso=/wm-smp.iso&diskname=win-final-40g&net=wisp&wisp=wisp%3A%2F%2F127.0.0.1%3A6103%2F&boot=hd&cpus=2&smpjit=1` |
| Machine | v64 pinned build (`bc033e2`), q35 + AHCI, **2 CPUs**, 2048 MiB, 1024x768 bochs VGA |
| Execution | `experimental_smp_jit` (`V64BootSpec.smpJit`); `get_jit_info().ir.enabled = 1`, `parallel: null` |
| Firmware | SeaBIOS, ACPI (derived: `cpus > 1` forces it; q35 requires it) |
| Disk | the existing 40 GiB `IdbDisk` `win-final-40g` (5.2 GiB of blobs), HD-first (`bootOrder: "hd"`) |
| Media | the evidence CD `wm-smp.iso` (`skip.cmd`/`diag.cmd`/`after.cmd`/`smp.cmd`); the driver package was omitted because the e1000 driver store was already on the disk |
| Network | `e1000` + `wisp://127.0.0.1:6103/` (relay with `allow_private_ips:true` for host evidence uploads) |
| Storage | `navigator.storage.persisted() == true` for the whole run (`unattended/storage-keeper.mjs` verified every 5 min), quota 10 GiB at start and 16.2 GiB from 5 min on |
| Browser profile | `/home/agent/wm-profiles/win-final` (its IndexedDB origin is `http://127.0.0.1:4190`, so the dev server listens on 4190; that is the profile's origin, not a fresh port) |

No reinstall: this is the disk that already reached the `wm` Explorer desktop,
booted again with a second vCPU. The earlier 2026-11-30 01:21Z run used the same
disk and page without `smpjit` (ports 6102/9334) and is kept as the interpreted
baseline.

## Method (JIT run)

1. `pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port 4190`
   from this worktree, `wisp-js-server -P 6103 -L NONE -O
   '{"allow_private_ips":true}'`, headless Chromium with
   `--unlimited-storage` and CDP on 9454 (`unattended/browser.mjs`), plus
   `unattended/storage-keeper.mjs` for the durable-storage grant.
2. Open the page above and let the installed system boot HD-first. Verify the
   JIT before waiting: `window.windowsLab.options.smpJit === true` and
   `window.machine.emulator.v86.cpu.get_jit_info().ir.enabled === 1`.
3. At the sign-in screen send the `wm` password (`skip.cmd` in `../oobe/`) as
   **paced PS/2 make/break scancodes**. `machine.typeText()` sends the whole
   string at once; on this guest only 4–5 of 10 characters landed and Windows
   reported *“The password is incorrect. Try again.”* One key per make/break
   pair (~350 ms make, ~300 ms break, ~250 ms between keys, Shift around
   uppercase/`:`) delivered 10/10 and produced *Welcome*.
4. On the desktop: Task Manager (Ctrl+Shift+Esc) → File → Run new task → `cmd`.
   Running `D:\smp.cmd` as the non-elevated `wm` token writes
   `C:\wm-smp.txt` and gets 12 *“Access is denied”* lines because `C:\` root is
   not writable without elevation. The same facts were measured by typing the
   individual commands (`echo %NUMBER_OF_PROCESSORS%`, `wmic cpu`,
   `ipconfig`, `curl`) in the `wm` console.
5. Task Manager → Performance → CPU was attempted for a per-core screenshot;
   the full view did not open (see below), so no Task Manager Performance
   screenshot is claimed.
6. Evidence: `results/` (result JSON, 45 s monitor samples, diagnostics,
   canvas screenshots). The profile, CD and driver binaries stay out of git.

## Result

| | 2 CPUs, JIT (`?cpus=2&smpjit=1`) | 2 CPUs, interpreted (`?cpus=2`) | 1 CPU control (`?cpus=1`) |
| --- | --- | --- | --- |
| Page → Windows logo | 0.4 min | ~0.8 min | ~0.5 min |
| Page → spinner on black | 4.1 min | 36.5 min | 3.5 min |
| Page → lock screen | **6.4–7.1 min** | **not reached** | 5.5 min |
| Page → sign-in (`wm` tile) | **8.6 min** | **not reached** | 6.1 min |
| Page → *Welcome* after password | **10.9 min** | **not reached** | 6.8 min |
| Page → `wm` Explorer desktop | **16.3 min** | **not reached** | ~12–12.5 min |
| Guest `%NUMBER_OF_PROCESSORS%` | **2** | not reachable | 1 (earlier oobe run) |
| Guest `wmic cpu` | **2 cores / 2 logical** | not reachable | — |
| `ipconfig` / `curl` | **192.168.86.100 / real page** | not reachable | 192.168.86.100 / real page |
| Stopped | 42.6 min, `machine.stop()` | 62.6 min, `machine.stop()` | ~14 min, `machine.stop()` |
| BSOD / reset / emulator error | none | none | none |

The JIT was real, not just requested. Page options at boot were
`cpus: 2, smpJit: true`; `V64Machine` adds `experimental_smp_jit: true`; and
the emulator reported:

```
jit.backend "ir", ir_available true, ir.enabled 1
page tier: 8,798 functions, 3,148,108,213 native instructions (at 7 min)
execution: cooperative, parallel null, quantum 32768
core 0: apic 0, runnable, retired 16,888,117,413, IPI sent 51,872
core 1: apic 1, runnable, retired 12,107,888,029, IPI sent 33,330
```

The earlier interpreted run (`evidence/2cpu-emulator-diagnostics.json`) at
62.4 min still had both cores runnable and exchanging IPIs but was an order of
magnitude slower at every stage.

### Why the JIT matters

v64's CPU (`src/cpu.js`) keeps multicore JIT opt-in:

```js
// Multicore JIT remains opt-in until the complete cross-core stress matrix passes.
const interpreted = deterministic || multicore && !settings.experimental_smp_jit;
```

`V64BootSpec.smpJit` (`packages/v64/src/machine.ts`) now maps to
`experimental_smp_jit`, and the Windows page's `?smpjit=1` passes it through.
Without it the same 2-vCPU disk ran interpreted and had not reached sign-in in
62.6 min. With it the guest reaches the desktop in 16.3 min, about 1.3× the
1-CPU JIT time, and both APs still execute and receive IPIs. Upstream still
calls the multicore JIT experimental; this is one measured desktop, not a
stability matrix.

### What is and is not claimed

- **Claimed:** the installed Windows 10 LTSC 2021 disk boots with 2 vCPUs,
  q35 + ACPI and `smpJit`; both cores are runnable and exchange IPIs; the guest
  sees `NUMBER_OF_PROCESSORS=2` and `NumberOfCores/NumberOfLogicalProcessors=2`;
  the `wm` account reaches an Explorer desktop in 16.3 min; the e1000 + Wisp NIC
  still DHCPs `192.168.86.100` and fetches `example.com`; no BSOD or emulator
  error.
- **Not claimed:** a Task Manager Performance screenshot of two CPUs (the
  stripped image's Task Manager stayed in “few details”, “There are no running
  apps”, and the full view did not activate); any performance benchmark;
  activation, update completion, stability over repeated boots or a general
  2-vCPU Windows compatibility matrix.
- **Not claimed:** `parallel: true` vCPU workers. This run used v64's
  cooperative JIT (`parallel null`), not cross-origin-isolated vCPU workers.

### Evidence

| Path | Content |
| --- | --- |
| `results/2026-11-30T02-27-48Z-win-smp-jit-2cpu.json` | JIT result, timeline, JIT/guest evidence, comparison, limits |
| `results/2026-11-30T01-21-26Z-win-smp-2cpu.json` | interpreted baseline result, timeline, cause |
| `results/evidence/2cpu-jit-monitor.jsonl` | 45 s samples: canvas stats, JIT counters, per-core state |
| `results/evidence/2cpu-jit-final-diagnostics.json` | options, stats, `get_jit_info`, `get_diagnostics`, `persisted`, quota |
| `results/evidence/2cpu-jit-logo-0.4min.png` | Windows logo |
| `results/evidence/2cpu-jit-spinner-4.1min.png` | spinner on black |
| `results/evidence/2cpu-jit-lockscreen-7.1min.png` | lock screen at 7.1 min |
| `results/evidence/2cpu-jit-signin-8.6min.png` | `wm` sign-in tile and password box |
| `results/evidence/2cpu-jit-welcome-11min.png` | *Welcome* after the password |
| `results/evidence/2cpu-jit-desktop-16.3min.png` | `wm` Explorer desktop |
| `results/evidence/2cpu-jit-processor-count.png` | `echo %number_of_processors%` → 2 |
| `results/evidence/2cpu-jit-wmic-cpu.png` | `wmic cpu` → 2 cores / 2 logical processors |
| `results/evidence/2cpu-jit-ipconfig-curl.png` | `ipconfig` and `curl example.com` |
| `results/evidence/2cpu-jit-taskmgr-few-details.png` | Task Manager few-details view (Performance tab not reached) |
| `results/evidence/2cpu-emulator-diagnostics.json` | interpreted run's diagnostics at 62.4 min |
| `results/evidence/1cpu-lockscreen-5min.png` | control lock screen |
| `results/evidence/1cpu-signin-welcome-7min.png` | control `wm` welcome |
| `results/evidence/1cpu-desktop-12min.png` | control `wm` Explorer desktop |

The profile, the CD and the driver package stay outside git.

