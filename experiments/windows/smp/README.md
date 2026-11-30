# Two vCPUs on the installed Windows 10 LTSC guest

The installed Windows 10 Enterprise LTSC 2021 profile
(`/home/agent/wm-profiles/win-final`, 5.1 GiB, outside git) was installed and
every earlier run used **one** emulated vCPU, because 2+ cores stall the Alpine
ISOLINUX ISO path. This experiment boots the *same* installed disk with
`?cpus=2` (v64 forces ACPI above one CPU) and, if Windows reaches it, signs in
as `wm` and measures what the guest sees and whether the desktop/NIC still work.
It did not reach the sign-in screen; the same page with `cpus=1` is the control.

**Result (2026-11-30 01:21Z): no desktop with 2 vCPUs inside 62.6 min.** Both
emulated CPUs are real and running — the emulator's per-core diagnostics show
APIC ids 0 and 1, both `runnable`, 13.33 B and 8.13 B retired instructions and
tens of thousands of IPIs exchanged — and the guest moved through the logo,
spinner and black-with-spinner boot phases without a BSOD, reset or emulator
error. But no sign-in screen appeared before the run was stopped. The same disk
and page with `cpus=1` reached the lock screen at ~5.5 min and the `wm` Explorer
desktop at ~12 min. The measured cause is the SDK's multicore path: v64 runs
2+ cores **cooperatively through the interpreter** (multicore JIT is opt-in as
`experimental_smp_jit`, and `parallel` is not requested), while 1 CPU uses the
JIT. Guest-side processor counts with 2 CPUs were not obtained because no
console was reachable. Details:
[`results/2026-11-30T01-21-26Z-win-smp-2cpu.json`](results/2026-11-30T01-21-26Z-win-smp-2cpu.json).

## Configuration

| Field | Value |
| --- | --- |
| Page | `http://127.0.0.1:4190/windows.html?machine=q35&disk=40960&mem=2048&iso=/wm-smp.iso&diskname=win-final-40g&net=wisp&wisp=wisp%3A%2F%2F127.0.0.1%3A6102%2F&boot=hd&cpus=2` |
| Machine | v64 pinned build (`bc033e2`), q35 + AHCI, **2 CPUs**, 2048 MiB, 1024x768 bochs VGA |
| Firmware | SeaBIOS, ACPI (derived: `cpus > 1` forces it; q35 requires it) |
| Disk | the existing 40 GiB `IdbDisk` `win-final-40g` (5.1 GiB of blobs), HD-first (`bootOrder: "hd"`) |
| Media | the evidence CD `wm-smp.iso` (OOBE scripts + `smp.cmd` + pinned Intel e1000 driver); the driver store from the earlier NIC run is already on the disk |
| Network | `e1000` + `wisp://127.0.0.1:6102/` (relay with `allow_private_ips:true` for host evidence uploads) |
| Storage | `navigator.storage.persisted() == true` for the whole run (`unattended/storage-keeper.mjs`), quota 10 GiB |
| Browser profile | `/home/agent/wm-profiles/win-final` (its IndexedDB origin is `http://127.0.0.1:4190`, so the dev server listens on 4190; that is the profile's origin, not a fresh port) |

No reinstall: this is the disk that already reached the `wm` Explorer desktop,
booted again with a second vCPU.

## Method

1. `pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port 4190`
   from this worktree, `wisp-js-server -P 6102 -L NONE -O
   '{"allow_private_ips":true}'`, headless Chromium with
   `--unlimited-storage` and CDP on 9334 (`unattended/browser.mjs`), plus
   `unattended/storage-keeper.mjs` for the durable-storage grant.
2. Open the page above and let the installed system boot HD-first.
3. At the sign-in screen type the `wm` password (`skip.cmd` in `../oobe/`).
4. On the desktop: Task Manager → File → Run new task → `cmd`, then run
   `D:\smp.cmd` (this directory). It records `NUMBER_OF_PROCESSORS`,
   `wmic cpu`, `wmic computersystem`, `systeminfo`, the
   `CentralProcessor` registry keys, `ipconfig`, `explorer.exe`/`dwm.exe`,
   `query session` and a `curl http://example.com`, writes `C:\wm-smp.txt`
   and uploads it to the host collector.
5. Task Manager → Performance → CPU for a screenshot of the per-core graphs.
6. Evidence: `results/` (result JSON, `smp.cmd` upload, canvas screenshots).
   The profile, CD and driver binaries stay out of git.

## Result

| | 2 CPUs (`?cpus=2`) | 1 CPU control (`?cpus=1`) |
| --- | --- | --- |
| Page → Windows logo | ~0.8 min | ~0.5 min |
| Page → boot spinner (logo + dots) | 12.2 min | ~1.6 min |
| Page → spinner on black | 36.5 min | 3.5 min |
| Page → smaller spinner on black | 57 min | (already at the lock screen) |
| Page → lock/sign-in screen | **not reached** | 5.5 min lock screen, 6.1 min sign-in |
| Page → `wm` desktop | **not reached** | ~12 min |
| Stopped | 62.6 min, `machine.stop()` | ~14 min, `machine.stop()` |
| BSOD / reset / emulator error | none | none |
| Disk activity | continuous IndexedDB chunk writes, profile 5.1 → 5.2 GiB | normal boot, store intact |

Emulator diagnostics at 62.4 min (`evidence/2cpu-emulator-diagnostics.json`):

```
execution: cooperative, fallback "not requested", quantum 32768, round 588815
core 0: apic 0, runnable, retired 13,334,879,353, IPI sent 54,744 / recv 30,576
core 1: apic 1, runnable, retired  8,125,639,544, IPI sent 28,139 / recv 52,307
```

So the second vCPU is not a dead device: Windows' APs are executing and the
cores interrupt each other. The run is **CPU-slow**, not hung.

### Why 2 vCPUs are slower

v64's CPU (`src/cpu.js`) runs multicore machines through the interpreter:

```js
// Multicore JIT remains opt-in until the complete cross-core stress matrix passes.
const interpreted = deterministic || multicore && !settings.experimental_smp_jit;
```

`V64BootSpec` passes `cpu_cores` and `acpi` but exposes neither
`experimental_smp_jit` nor `parallel`, so `?cpus=2` is the cooperative,
interpreted path. On the same boot stage the 1-CPU JIT path is roughly an order
of magnitude faster (3.5 min vs 36+ min to the post-logo spinner). No ACPI error,
BSOD or deadlock was observed; the difference is throughput.

### What is and is not claimed

- **Claimed:** the installed disk boots with `cpus=2` + ACPI + q35; Windows'
  kernel starts both APs and they execute and receive IPIs; no crash/BSOD.
- **Not claimed:** a 2-vCPU Windows desktop, sign-in, `%NUMBER_OF_PROCESSORS%`,
  `wmic cpu`, Task Manager, `systeminfo` or NIC/HTTP on 2 CPUs — none was
  reachable in 62.6 min.
- **Not claimed:** that 2 vCPUs are permanently unusable. Exposing v64's
  `experimental_smp_jit` (or `parallel: true`, which also needs the
  cross-origin-isolated vCPU workers) and re-measuring is the next experiment.
  The harness (`smp.cmd`) already records the guest-side facts when a desktop is
  reachable.

### Evidence

| Path | Content |
| --- | --- |
| `results/2026-11-30T01-21-26Z-win-smp-2cpu.json` | full result, timeline, comparison, cause, limits |
| `results/evidence/2cpu-emulator-diagnostics.json` | `cpu.get_diagnostics()` at 62.4 min |
| `results/evidence/2cpu-boot-logo.png` | 2-CPU Windows logo |
| `results/evidence/2cpu-boot-spinner-12min.png` | 2-CPU logo + spinner at 12 min |
| `results/evidence/2cpu-transition-black-37min.png` | 2-CPU display reset at 37 min |
| `results/evidence/2cpu-final-63min.png` | last 2-CPU frame before `stop()` |
| `results/evidence/1cpu-lockscreen-5min.png` | control lock screen |
| `results/evidence/1cpu-signin-welcome-7min.png` | control `wm` welcome |
| `results/evidence/1cpu-desktop-12min.png` | control `wm` Explorer desktop |

The profile, the CD and the driver package stay outside git.

