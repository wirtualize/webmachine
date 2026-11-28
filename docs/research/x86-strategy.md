# x86 / x86-64 execution strategy

Status: research report, 2026-11-28. Not an ADR. Read-only investigation plus
this file; no other WebMachine files were changed.

Scope: how WebMachine should run x86 and x86-64 software — DOS/Windows games,
32-bit and 64-bit Windows, x86 Linux binaries, and x86-64 Linux user programs —
without giving up the browser-native design. The report separates what was
measured here from what upstream claims, and it recommends a staged path with
gates rather than a single bet.

Companion documents: `docs/research/unkernel.md`,
`docs/decisions/0001-unkernel-initial-backend.md`, `ARCHITECTURE.md`,
`ROADMAP.md`.

---

## 0. Executive summary

1. **The premise that a practical x86-64 browser emulator does not exist is
   outdated.** Two v86 forks added long mode during 2026:
   `speedyHKjournalist/v64` and `portlandhodl/v86_64`. Both are BSD-2-Clause,
   both boot unmodified 64-bit Linux, and both keep the v86 JavaScript API.
   `v64` additionally claims Windows 8.1 x64 with Direct3D 9–11 through a
   paravirtual VMware SVGA II driver rendered on WebGPU.
2. **We verified the 64-bit Linux claim, not the Windows claim.**
   On this host, `v64` (commit `bc033e2`) passed its own two-core x86-64 Alpine
   3.24 gate: login at 67.7 s, all 64-bit and 32-bit compatibility probes at
   70.7 s, `X64_LINUX_PASS`. `v86_64` (commit `c394574`) booted Alpine 3.19
   x86_64 in 46 s and measured 634 MIPS in 64-bit JIT mode.
3. **Do not write a new x86-64 JIT.** The mature path is a v86-lineage
   full-system emulator with a page-granular x86-to-wasm JIT. Writing a new
   decoder, MMU, device model and JIT would duplicate years of work and would
   start behind.
4. **Keep the two execution models separate.**
   - Full-system PC (Windows, DOS, arbitrary OSes): use `v64` (fallback
     `v86_64`, legacy fallback upstream `v86`).
   - x86-64 Linux *user binaries*: `box64` inside the existing aarch64
     Unkernel guest is already available and measured; Blink/webix is a
     lightweight but much slower single-process alternative.
5. **Aero is not usable.** The current `wilsonzlin/aero` repository is a
   different project from the “x86-64-to-wasm translator” in the brief; it has
   no license file (GitHub reports no license), its browser Windows 7 desktop
   is not achieved, its JIT is not the validated execution path, and its own
   performance document bounds the design at roughly 4.5 MIPS today and
   50–150 MIPS when mature. Do not copy or depend on it.
6. **QEMU-wasm is a research fallback, not a product base.** It booted Alpine
   x86_64 in 56.4 s and took 28.3 s for the same 20k shell loop that `v64`
   ran in 1.5 s. It is GPL-2.0 QEMU plus experimental wasm patches, with open
   correctness bugs in its wasm TCG backend.
7. **Windows graphics is the real long pole, not the CPU.** Browsers expose
   WebGL2 and WebGPU, not Vulkan. DXVK needs Vulkan (1.3-class features for
   current releases) and VKD3D-Proton requires Vulkan 1.3 plus descriptor
   indexing; neither runs unmodified in a browser. The credible browser path
   is a paravirtual GPU with a Windows WDDM driver that translates D3D to
   WebGPU. `v64` claims that path for Windows 8.1 x64; Aero designed it but
   never compiled a driver.
8. **Recommendation:** adopt `v64` as the x86/x86-64 full-system backend
   behind the existing `Machine` contract, keep Unkernel as the fast aarch64
   Linux backend, expose `box64` for x86-64 Linux user binaries, and gate the
   Windows/gaming work on an independent Windows 8.1 x64 reproduction. Do not
   build a native x86-64 front end in kwemu until measurements show box64 is
   the bottleneck.

---

## 1. What “x86 support” means: two different problems

The word “emulator” hides two architectures with different constraints.

| | User-mode emulation | Full-system emulation |
| --- | --- | --- |
| What runs | One Linux ELF process (or a tree of them) | Firmware, bootloader, kernel, drivers, OS, apps |
| Syscalls | Emulator implements the Linux ABI | Real guest kernel does; devices are emulated |
| Address space | Guest virtual addresses usually become host addresses | Guest physical RAM plus a software MMU |
| Startup | Milliseconds to a second | Seconds to minutes (BIOS, kernel, services) |
| Windows | Not applicable (Windows is not Linux) | The only way to run Windows itself |
| Examples | Blink/webix, box64, FEX, qemu-user | v86, v64, qemu-system, Aero |
| WebMachine fit | Fast CLI/tool compatibility inside an existing Linux | A second backend for OS-level compatibility |

A user-mode emulator cannot boot Windows, and a full-system emulator pays for
BIOS, devices and kernel boot even when the user only wanted to run one
binary. WebMachine needs both, for different jobs.

There is a third, narrower case: **x86-64 Linux user binaries inside the
existing Unkernel guest**. That is not a new backend at all; it is `box64`
(or FEX) running as an aarch64 Linux process, translating x86-64 to aarch64,
which kwemu then translates to wasm. It is layered but already works. Section
6 covers it.

---

## 2. Evidence standard and host

Tags used below:

- **[measured]** — I ran it in this environment and quote the result.
- **[code]** — read directly from source, headers or type definitions.
- **[docs]** — upstream prose only.
- **[claim]** — an upstream test or compatibility statement I did not
  reproduce.

Host for all measurements unless stated otherwise:

| Item | Value |
| --- | --- |
| CPU | 11th Gen Intel Core i5-11400F, 6 threads, 2.60 GHz |
| RAM | 15 GiB |
| OS | Ubuntu-class Linux VM |
| Node | v24.22.2 |
| Browser | headless Chromium from Playwright 1.65.1 |
| Date | 2026-11-28 |

The host is shared and not a benchmark machine. Numbers are useful for
order-of-magnitude comparisons, not for marketing. Browser and Node numbers
are not directly comparable: Node has no rendering/compositor work, while a
browser page does. I say which one a number came from.

Artifacts examined (shallow clones in `/tmp/opencode/research/`):

| Artifact | Identity |
| --- | --- |
| v86 upstream | `copy/v86` `3d290f2fcdde31e41a70374fc87fc6ba19bc6849` (2026-10-30) |
| v86_64 fork | `portlandhodl/v86_64` `c394574477b57eadfc859f593b4aecb08fa37cb6` (2026-10-14) |
| v64 fork | `speedyHKjournalist/v64` `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (2026-11-22) |
| debugdoctor v64 | `debugdoctor/v64` `6d33b5b9f8a41ec9bb8f435846b70aa1b855309d` (2026-10-07) |
| Aero | `wilsonzlin/aero` `a9c285941109cd85ac858a4bcd255fa5e6e15389` (2026-10-22) |
| QEMU-wasm | `ktock/qemu-wasm` `0ef7b4e2814b231705d8371dd7997f5b72e70baf` (2025-09-04), QEMU 8.2.0 |
| TinyEMU | `tinyemu-2019-12-21.tar.gz` from bellard.org (MIT) |
| Blink | `jart/blink` `f006a4fc6f9b8de9272504fdff0dbbe5ce5dc580` (2025-12-10) |
| webix | `AnEntrypoint/webix` `b2b56a63a2954ab4849fb09403d9363a6298bd71` (2026-09-03) |
| box64 | `ptitSeb/box64` `21cf1b4f98c5f0975b191bb2dea8e0961db2d46f` (2026-11-27) |
| FEX | `FEX-Emu/FEX` `d663eb8ed82f76b40a20d35b886f17e9f5b067a0` (2026-11-27) |
| Hangover | `AndreRH/hangover` `56e385b7ff490edd281b288f420677093563560b` (2026-08-28) |
| Unkernel | `pithings/unkernel` `bc6e5ba6a06f6fd729a240d8774ec84c8e8dca66` (2026-11-27) |
| RVVM | `LekKit/RVVM` `abb3ace2cd5a8ed7be00394212551abd630745e1` (2026-10-31) |
| WebMachine tree | `52ac9218bfe7224eb726d5f206af1fd50aef4f88` plus parallel-agent work |

---

## 3. v86 upstream: the mature 32-bit baseline

### 3.1 Architecture and JIT

v86 is a PC emulator written in JavaScript with a Rust core compiled to wasm.
Its CPU is x86 at “around Pentium 4 level, including full SSE3” and explicitly
**no 64-bit extensions, no multicore** ([docs] `Readme.md`). Its JIT is
page-granular: the interpreter records entry points and page hotness; a hot
page is compiled into one wasm function containing a `br_table` dispatcher and
stackifier-structured control flow. It uses a 4 MiB TLB-like cache, a lazy
flags model, and Berkeley SoftFloat for exact 80-bit x87.

Key source facts ([code] `src/rust/jit.rs`, `docs/how-it-works.md`):

- `JIT_THRESHOLD = 200 * 1000` interpreted instructions before a page is hot.
- `MAX_PAGES = 3` pages per wasm module; `MAX_EXTRA_BASIC_BLOCKS = 250`.
- No module linking: the current module exits, the main loop enters the next.
- Fast-path memory access is a TLB check plus a direct load/store; slow path
  handles page walks, MMIO, page faults and code-page writes.
- The JIT and interpreter share one generated instruction table
  (`gen/x86_table.js`), also used to generate tests.

This design is the ancestor of both 64-bit forks and is the reason they could
add long mode without rewriting the device model.

### 3.2 Instruction coverage

[docs] `Readme.md` says:

- 32-bit protected mode, Pentium 4-level, SSE3.
- Missing: task gates, far calls in protected mode, some 16-bit protected-mode
  features, single stepping (trap flag, debug registers), some FP/SSE
  exceptions, multicore, 64-bit.
- x87 via SoftFloat: precise but slow.

There is no AVX, no AVX2, no SSE4, no 64-bit mode and no SMP in upstream v86.
Windows 7 is an open issue (`copy/v86#1666`, “Windows 7 isn't working”); the
64-bit request `#772` was closed as a duplicate of `#133`, which is not a
64-bit implementation.

### 3.3 What boots

Upstream demos ([docs] `Readme.md`) include FreeDOS, MS-DOS 6.22, Windows
1.01, 95, 98, 2000, Linux (Arch, Buildroot, DSL, TinyCore), FreeBSD, OpenBSD,
Haiku, ReactOS, 9front, Android-x86 1.6/4.4, KolibriOS, QNX, Oberon and
SkiftOS. The Windows NT guide covers NT 3.1/3.51/4.0 and 2000/XP, with
workarounds; Vista+ is described as requiring ACPI and 512 MB+.

Image requirements ([docs] `v86.d.ts`, `Readme.md`):

- SeaBIOS + VGA BIOS (bundled `bios/`), a raw disk/floppy image or ISO.
- `async: true` plus `size` for HTTP Range streaming; `.zst` state images are
  decompressed internally.
- 32-bit guest; default `memory_size` 64 MiB; Windows typically 256–1024 MiB.
- No `SharedArrayBuffer` requirement. v86 is single-threaded; its built-in
  worker bus is commented out in `src/browser/starter.js`, so a worker host
  must be built around it.

API: `new V86({ screen_container, bios, vga_bios, cdrom, hda, fda, autostart,
... })`, with `serial0_send`, `save_state`, `restore_state`,
`get_instruction_counter`, screen/keyboard/mouse events. BSD-2-Clause.

### 3.4 Measured performance

[measured] On this host, Node 24.22, `tests/benchmark/linux-boot.js`,
`images/linux3.iso`, 32 MiB guest:

| Mode | Boot to `~%` prompt | 20k shell loop |
| --- | ---: | ---: |
| JIT | 2.14 s | 1.595 s |
| Interpreter (`DISABLE_JIT=1`) | 4.81 s | 6.237 s |

The shell loop is `time sh -c 'i=0; while [ $i -lt 20000 ]; do i=$((i+1));
done'`; it is shell-heavy, not a CPU microbenchmark. The JIT is ~2.25× faster
on boot and ~3.9× on the loop. The loop number is close to WebMachine’s
Unkernel Chromium baseline (1.612 s JIT / 2.398 s interpreter for the same
20k loop), but the guests and hosts differ; treat it as an order of magnitude,
not an apples-to-apples result.

### 3.5 Verdict

v86 is the right **32-bit/DOS/legacy** baseline: mature, BSD-2, well tested,
and already known to boot Windows 95/98/2000 and many hobby OSes. It is the
wrong base for 64-bit Windows or x86-64 Linux, because 64-bit support is
absent by design, not a missing feature flag.

---

## 4. The 64-bit v86 forks: the headline finding

Two independent forks added long mode in 2026. They matter more than any
greenfield project because they inherit v86’s devices, BIOS boot, image
format, networking and API, and they are permissively licensed.

### 4.1 v64 (`speedyHKjournalist/v64`) — the broadest candidate

[docs] `Readme.md`, `docs/x86-64.md`, `docs/multicore.md`,
`docs/gpu-devices.md`; [code] `src/rust/x64/`, `src/rust/jitrt/`,
`tests/x64/`.

What it is:

- A v86 fork (`package.json` still names `v86`, version 0.5) that runs x86
  32-bit, x86-64, and ARM64 virtual machines in the browser.
- `cpu_type: "x86_64"`: long mode and compatibility mode, 4-level paging,
  NX, 2 MiB pages, SYSCALL/SYSRET, CMPXCHG16B, 48-bit linear and 36-bit
  physical addresses.
- CPU features: baseline through SSE3, POPCNT, RDRAND; optional
  `cpu_features` presets for SSSE3/SSE4.1/SSE4.2, XSAVE, AVX, AVX2, FMA,
  F16C, BMI1/BMI2, LZCNT, MOVBE. No AVX-512, AES-NI, PCLMULQDQ, SHA, PCID,
  VMX/SVM, x2APIC.
- Up to 8 cores, cooperative or parallel in Workers; parallel mode needs
  `SharedArrayBuffer` and therefore COOP/COEP.
- i440FX and Q35/AHCI/PCIe/ACPI/HPET/SMBus machines; IDE and AHCI/SATA,
  virtio block/net/9p/console/input/sound/GPU; VMware SVGA II and virtio-gpu.
- Graphics: VMware SVGA II with a Windows 8.1 WDDM driver, D3D9–11 through
  WebGPU; virtio-gpu with virgl OpenGL 4.3 and Venus Vulkan 1.1 for Linux
  guests; a “graphics proxy” for Windows 2000/XP OpenGL/D3D8/D3D9 through
  proxy DLLs and a guest driver.
- 36-bit physical address space with `extended_memory_size` stored outside
  wasm memory; 6.5 GiB tested. Snapshots of extended RAM are restricted.
- BSD-2-Clause; active (PRs through #83, last push 2026-11-22).

[claim] Compatibility table from `Readme.md`:

- Verified: MS-DOS 6.22/FreeDOS, Windows 3.x, 95/98/ME, NT 4/2000, XP
  (32-bit, one core), Windows 8.1 x64 (from an installed image, 1/2/4 cores,
  D3D9–11 on `vmware_svga`), 32-bit Linux 4.16/6.8/6.18, Alpine 3.24 x86_64
  (1/2/4 cores), Alpine 3.24 aarch64, Android 16 arm64.
- Not verified: Windows Vista (install CD only starts), Windows 7, Windows
  10.
- Known to work on the 32-bit CPU: ReactOS, KolibriOS, Haiku, Android-x86 up
  to 4.4-r2, FreeBSD, 9front, QNX, SerenityOS, SkiftOS, Arch Linux 32.
- Plan 9 and OS/2 do not work.

[measured] I ran the repository’s own two-core x86-64 Linux gate
(`tests/x64/linux_boot.mjs`) against the pinned Alpine 3.24 ISO, using a
locally extracted `bsdtar`:

```
X64_LINUX_LOGIN_MS 67737
X64_LINUX_PROBES_MS 70681
X64_LINUX_PASS
```

The test boots the unmodified Alpine kernel and initramfs, runs a 64-bit probe
and a 32-bit compatibility probe, and asserts: two online CPUs, a LOCKed
counter of 40,000, threads that ran on each CPU, a remote TLB shootdown, a
syscall entry, 24 migrations and 16 signals per core, 64 self-modifying-code
rounds, and direct I/O. That is a stronger statement than “the shell prompt
appeared”: the 64-bit SMP path, compatibility mode, signals and SMC all ran.
The run used the debug wasm and cooperative two-core scheduling, so 67.7 s is
not a release-build boot time.

[measured] For a simpler, independently controlled comparison I also booted
Alpine 3.19 x86_64 from its ISO through SeaBIOS with the v64 debug build:
login at 42.7 s, 20k shell loop 1.505 s, one core, Node 24.22.

### 4.2 v86_64 (`portlandhodl/v86_64`) — the focused 64-bit Linux fork

[docs] `Readme.md`, `TODOS.md`; [code] `src/rust/jit64.rs` (~4.3k lines),
`tests/benchmark/bench64.js`, `tests/longmode/alpine.js`.

What it is:

- A v86 fork that “diverged into its own project”; 32-bit behavior is meant
  to stay bit-identical.
- Long mode: EFER.LME/LMA/SCE/NXE, 64-bit and compatibility segments,
  canonical 48-bit addresses, 4-level paging, 4 KiB/2 MiB pages, NX, SMEP,
  `syscall`/`sysret`, `swapgs`, 16-byte IDT gates, TSS IST.
- SSE through SSE4.2; 16 XMM registers in 64-bit mode; no AVX.
- One CPU; guest physical memory up to 4 GiB in the normal wasm32 build; a
  `mem64` build reaches 16 GiB but saved state above 2 GiB is unfinished.
- JIT: one wasm function per page, 64-bit registers in i64 locals, lazy flags,
  direct memory fast path; interpreter fallback for unsupported ops.
- BSD-2-Clause; created 2026-10-02, only 2 stars, last push 2026-10-15.

[claim] `Readme.md` / `TODOS.md`:

- Alpine 3.19 x86_64 ISO to root shell in ~28 s (their host), 64-bit code in
  the JIT.
- Debian testing Xfce and Ubuntu 26.04 GNOME live ISOs reach their desktops;
  Xubuntu 24.04 in progress.
- ~530 MIPS 64-bit JIT vs ~80 interpreted; 32-bit JIT ~1100–1200 MIPS.

[measured] On this host:

| Test | Result |
| --- | ---: |
| `bench64.js 64` 64-bit JIT | 634.2 MIPS (second run 559.5) |
| `bench64.js 32` 32-bit JIT | 807.2 MIPS |
| `bench64.js 64`, `DISABLE_JIT=1` | 56.6 MIPS |
| Alpine 3.19 x86_64 ISO boot, release wasm | 46 s |
| Alpine 3.19 x86_64 ISO boot, debug wasm | 53 s |
| 20k shell loop | 1.839 s |

The 64-bit JIT is ~11× the interpreter on the same microbenchmark. The boot
time is slower than the upstream claim, which is expected on a shared 6-thread
VM versus their host.

### 4.3 `debugdoctor/v64` — an earlier, narrower fork

[docs] `README.md`; [code] `src/rust/`.

- Adds long mode and SSE2/SSE3 to v86; “Alpine is the only image verified so
  far”; 32-bit support is in the tree but not re-verified.
- Created 2026-09-21, no stars, last push 2026-10-07, BSD-2.
- Useful as a second implementation and for differential tests, not as the
  primary backend.

### 4.4 Which fork?

| | v64 (`speedyHKjournalist`) | v86_64 (`portlandhodl`) |
| --- | --- | --- |
| Long mode | yes | yes |
| 64-bit JIT | page tier, measured 1.5 s loop | page JIT, 634 MIPS |
| 32-bit | full v86 + compatibility | inherited v86, bit-identical goal |
| SMP | up to 8 cores, cooperative/parallel | one CPU |
| AVX/AVX2 | optional presets, AVX2 available | SSE4.2 max |
| RAM | 4 GiB wasm + host-backed extended RAM, 6.5 GiB tested | 4 GiB, 16 GiB mem64 build |
| 3D | VMware SVGA/virtio-gpu/WebGPU, D3D9–11 claim | none (software) |
| Windows | 8.1 x64 claim; 7/10 not verified | 32-bit v86 guests only |
| Activity | 47 stars, PRs through #83, Nov 2026 | 2 stars, Oct 2026 |
| License | BSD-2 | BSD-2 |

**Recommendation:** evaluate `v64` first because it subsumes the Linux target
and is the only candidate with a plausible Windows 8.1 x64 + D3D11 path. Keep
`v86_64` as a fallback for a Linux-only backend: it is smaller, focused and
easier to audit. Do not maintain both long-term without a reason.

### 4.5 Maturity caveats

These are young projects, not upstream v86:

- `v64` was created 2026-05-03 and has one visible maintainer; its feature
  surface (Symbian, Android, ARM64, Windows 8.1, WebGPU) is far broader than
  what a small team can independently audit. The two-core Linux gate passing
  is real, but it is one gate.
- `v86_64` was created 2026-10-02, has 2 stars, and its repository history is
  squashed in our shallow clone. “Everything 32-bit still runs bit for bit”
  is a claim; upstream v86’s 32-bit test suite should be rerun before relying
  on it.
- Both inherit v86’s device model and BIOS images. The BIOS binaries carry
  their own licenses (SeaBIOS/SeaVGABIOS, LGPLv3); preserve notices.
- Neither has a security review. Running untrusted disk images is a large
  attack surface even inside wasm.

---

## 5. Aero: not the project in the brief, and not usable

### 5.1 The premise is wrong for this repository

The brief describes Aero as an “x86-64-to-wasm static/dynamic translator”.
The current `wilsonzlin/aero` is **“Windows 7 in the browser”**: a
greenfield Windows 7 SP1 x64 system emulator with a Rust→wasm core, Web
Workers, WebGPU and a custom WDDM driver. The GitHub repository was created
2026-01-10 (API metadata), and its current HEAD is `a9c2859` “WIP”. I found no
earlier translator at this URL or in the available history. If an older Aero
existed, it is not what a dependency would fetch today.

### 5.2 Current state

From `wiki/state/repo-state-and-structure.md` [docs]:

- Phase: “the Windows 7 desktop is reached natively; the browser desktop is
  not.”
- The native runner claims an installed Windows 7 SP1 x64 guest reaches a
  fully rendered desktop (36 processes, 479,996 of 480,000 pixels non-black at
  800×600×32), without scaffolding, from a checkpoint. This is an upstream
  claim; the checkpoint files are not committed, and the “byte-identical
  reproduction” claim is explicitly marked unverified by the authors.
- Browser WDDM end-to-end is `[ ]`; “no guest driver has ever been compiled”;
  the browser suite “has not been run in this environment”; networking and
  audio were never exercised against a Windows 7 guest.
- The JIT is “real two-tier x86→WASM JIT” (~57k LOC per its docs in
  `crates/aero-jit-x86/`), but “guest-CPU bench notes say only
  `mode: interpreter` is expected to work initially”; the machine that boots
  Windows 7 does not use it.
- `cargo test --workspace` is reported 9,766 pass, 7 fail; the failures are
  IDE/ATAPI interrupt tests. That is a test-suite result, not browser
  functionality.

### 5.3 Performance: its own documents rule it out

`wiki/areas/performance.md` is unusually honest and is the most useful part of
the repository [docs]:

- Headline targets (“≥500 MIPS”) are design goals, not measurements.
- On the Windows 7 desktop checkpoint: interpreter ~210 ns/guest instruction,
  compiled code ~39 ns, JIT coverage plateaus near 60%.
- Blending those: 9.2 MIPS at 60% coverage with 38.8 ns compiled code; even
  free compiled code caps the machine at 11.9 MIPS at that coverage.
- 100% coverage at the 7 ns best-case compiled cost is 142.9 MIPS.
- “**That target is not reachable by x86-to-WASM translation**; something in
  the region of 50–150 MIPS is what a mature version of this design supports.”
- What actually executes today: Tier-0 only 1,326 host instructions per guest
  instruction; `--jit` 1,267 — about **4.5 MIPS**, a factor of ~110 from the
  target.

For comparison, `v86_64` measured 634 MIPS on a tight 64-bit integer
microbenchmark and `v64` ran the 20k shell loop in 1.5 s. Aero’s block-at-a-time
translation has ~293 ns fixed cost per block entry, and its coverage is low;
that is the wrong end of the design space for x86.

### 5.4 License and verdict

- GitHub API reports `license: null`; there is no `LICENSE` file at the
  repository root; workspace crates do not declare a license. Absence of a
  license means all rights reserved, not “free to reuse”. **This is a hard
  blocker for copying code or shipping binaries.**
- Even with a license, it is a full-system Windows 7 project with no browser
  desktop, no compiled WDDM driver, no validated JIT, and a self-bounded
  50–150 MIPS mature design.

Verdict: **do not use Aero as a dependency, code source or performance
reference**. Its wiki is useful as a survey of the Windows 7 problem and as a
cautionary measurement of block-at-a-time translation. Its “no one has booted
64-bit Windows in a browser” precedent claim is stale if `v64`’s Windows 8.1
claim holds; in any case it is not evidence that Aero can.

---

## 6. Box64 and FEX: excellent at what they do, not wasm-portable

### 6.1 What they translate

| | Box64 | FEX-Emu |
| --- | --- | --- |
| Guest | x86_64 Linux user space (and 32-bit via Box32) | x86 and x86-64 Linux user space |
| Host | ARM64, RV64, LoongArch64 | ARM64 (ARMv8.0 + FP + CRC32) |
| Method | DynaRec to ARM64/RV64/LA64; x86_64 interpreter fallback; wraps native libs | x86→IR→ARM64 JIT; thunks to host libs |
| Windows | `docs/WINE.md`: x86_64 Wine under Box64, or ARM64 Wine WOW64/ARM64EC | Wine/Proton; Hangover uses ARM64EC + FEX |
| License | MIT | MIT |

Box64 is not a full-system emulator. It loads an x86-64 ELF, maps the guest
address space into the host address space, translates basic blocks, and
forwards library calls to native aarch64 libraries where it can. `src/custommem.c`
shows the assumptions: guest mappings start at `0x100000000`, `mprotect` is
used for W^X, and `PROT_EXEC` pages are normal host memory. It relies on
`SIGSEGV` for self-modifying code and on `dlopen`/wrapped libraries for the
rest of user space.

FEX is similar but JITs to ARM64 through an IR. It requires a 48-bit host
address space (`Setup48BitAllocatorIfExists` in
`FEXCore/Source/Utils/Allocator.cpp`), `mprotect`, signal delivery (including
the deferred-signal machinery in `docs/DeferredSignals.md`), and an x86-64
rootfs. Its output is ARM64 machine code.

### 6.2 Can they compile to wasm32?

No, not without a rewrite:

- **Address space:** guest pointers are host pointers. wasm32 has a single
  4 GiB linear memory; x86-64 user space expects a 47-bit virtual address
  space. Box64’s mappings at 4 GiB+ cannot exist.
- **W^X and codegen:** both emit native ARM64/RV64 code into executable host
  pages and patch it. wasm has no arbitrary code generation, no executable
  data pages and no self-modifying code; a wasm backend would have to emit
  wasm modules instead, which is a new JIT, not a port.
- **Signals:** both use host signal handlers for faults, SMC and guest signal
  delivery. wasm has no signals; trap handling is a host import, not a POSIX
  signal frame.
- **mmap/mprotect/dlopen/threads:** wasm has no mmap, mprotect, dlopen or
  native threads outside shared-memory Workers; the Linux ABI layer would
  have to be reimplemented.
- **Codegen target mismatch:** even a wasm64 build of FEXCore would still emit
  ARM64, which wasm cannot run. You would need an ARM64→wasm translator behind
  it, which is exactly the layered emulation that already exists inside
  Unkernel.

I found no Box64 or FEX wasm port or experiment. The closest wasm user-mode
x86-64 project is Blink/webix (section 7.4), which is a separate codebase.

### 6.3 The practical use: inside the aarch64 guest

This is already implemented in Unkernel’s Debian image and measured upstream
(`.agents/x64.md`, 2026-11-25, i7-10700K, Node 24, JIT on, 2 GiB):

| Workload | Native aarch64 (ms) | box64 | qemu-user |
| --- | ---: | ---: | ---: |
| CoreMark, 3000 iterations | 1,326 | 2.3× | 5.8× |
| float loop (SSE vs AdvSIMD) | 192 | 2.1× | 44× |
| zstd -3, 8 MiB | 526 | 2.4× | 11× |
| xz -6, 1 MiB | 2,083 | 1.9× | 5.4× |
| sqlite | 3,039 | 2.4× | 9.5× |
| `python3 -c pass` | 238 | 6.7× | 60× |
| `node -e 0` (Node 22) | 356 | 25× | 58× |
| dash spawning 40 `true` | 66 | 40× | 475× |

Translation: box64 is ~2–2.4× native aarch64 on compute, but 6.7–40× on
startup-heavy work. That is good enough for many Linux CLI tools and bad for
process-spawning build systems. Compatibility gaps are documented: box64
0.3.4/0.4.3 fails some TLSDESC relocations, wrapped libs lag Debian’s, box32
(i386) is weak, and the OpenSSL CLI does not run. Unkernel’s own conclusion is
that a native x86-64 front end would mainly win startup/spawning and wrapped
library calls; on pure compute the gain over box64 would be small.

**WebMachine action:** expose the existing box64 path (binfmt_misc is already
in Unkernel’s Debian image) as the x86-64 Linux user-binary capability, with a
clear “Linux ELF, not Windows” label. Do not port Box64/FEX to wasm.

---

## 7. Direct x86-to-wasm: the design space and the evidence

### 7.1 QEMU-wasm (TCG → wasm + TCI)

[docs] `README.md`; [code] `tcg/wasm32.c`, `tcg/tcg.c`, `meson.build`.

QEMU-wasm is QEMU 8.2 patched to run under Emscripten. It adds a wasm32 TCG
backend that translates each translation block (TB) into a wasm module and
instantiates it through `WebAssembly.Module`/`Instance`. It also keeps QEMU’s
TCI interpreter for cold code:

- Only TBs that run many times (“e.g. 1000”) are compiled to wasm; compilation
  overhead and browser module limits make “compile everything” slower.
- `INSTANTIATE_NUM = 1500` (module slots).
- Built with `-pthread`, `-matomics`, `-sASYNCIFY`, `-sTOTAL_MEMORY=2300MB`;
  requires cross-origin isolation for SharedArrayBuffer/threads.
- The x86_64 build uses `--target-list=x86_64-softmmu --cpu=wasm32`; the
  demo uses an Alpine x86_64 guest.

[measured] The public demo (`ktock.github.io/qemu-wasm-demo`,
`alpine-x86_64.html`, Alpine 3.21, Linux 6.12) in headless Chromium:

| Metric | Result |
| --- | ---: |
| Page load → `login:` | 56.4 s |
| 20k shell loop (`time sh -c ...`) | 28.32 s guest, 29.3 s wall |

That is ~18× slower than `v64` on the same loop and ~140× slower than
Unkernel’s Alpine boot-to-prompt path. QEMU-wasm is a remarkable engineering
demo, but it is not competitive for interactive use.

Risks:

- QEMU is GPL-2.0; the wasm patches are distributed with it. Shipping it in a
  product has source-release obligations and a large audit surface.
- Open correctness bugs in the wasm backend: issues #52 (POPCNT operands), #53
  (ctpop), #54 (i32 upper bits), #47/#49 (stale `HEAP8` views), #48 (Asyncify
  rewind), #50 (thread stacks). These are exactly the kind of bugs that
  corrupt guest state silently.
- 2.3 GB total wasm memory leaves little for a Windows guest; no 64-bit
  Windows evidence.
- ASYNCIFY and pthreads add latency and complexity.

### 7.2 TinyEMU / JSLinux

[docs] TinyEMU is MIT and small; its public tarball
(`tinyemu-2019-12-21`) has `x86_cpu.c` as a **stub**:

```c
X86CPUState *x86_cpu_init(PhysMemoryMap *mem_map)
{
    fprintf(stderr, "x86 emulator is not supported\n");
    exit(1);
}
```

JSLinux’s current x86-64 emulator is based on TinyEMU compiled to
JavaScript/wasm. Its technical notes claim a 64-bit x86 CPU with x87, PAE/NX,
SVM, AVX2/AVX-512/APX, and Windows NT support, at about **100 MIPS** on a 2017
Firefox. But the notes say only “the source code of the RISC-V version is
available in the TinyEMU project.” The x86 engine is not in the MIT TinyEMU
tarball; there is no reusable x86-64 source here. Treat JSLinux as an
existence proof for an interpreter, not a code base.

### 7.3 RVVM

[docs] `README.md`, `LICENSE-MPL`.

RVVM is a RISC-V virtual machine with a tracing JIT and x86_64, ARM64 and
RISC-V host backends. It is MPL-2.0, not x86, and has no wasm JIT backend. Its
lesson is architectural: a tracing JIT with a host-specific backend can beat
QEMU TCG, but adding a wasm backend is a new code generator, not a build flag.
It does not solve WebMachine’s x86 problem.

### 7.4 Blink / webix: x86-64 user-mode in wasm32

[docs] `jart/blink` README; `AnEntrypoint/webix` README, `test.js`.

Blink is a tiny x86-64 Linux user-mode emulator (ISC, ~221 KB; ~115 KB with
features disabled). It has an interpreter and a JIT for x86-64/aarch64 hosts,
~150 Linux syscalls, fork/clone, signals and a VFS. `webix` is a 2026 host
that compiles Blink to wasm32 with `NOJIT` and exposes it to Node and the
browser. [measured] Its test suite passes 23/23 on this host, including a
static musl busybox, Alpine `apk`, dynamic `ld-musl`, SSE2, snapshots,
sockets, `pipe()` and a framebuffer.

Limits [docs]/[measured]:

- **No JIT in wasm.** Blink’s JIT emits x86-64/aarch64 machine code; the wasm
  build is interpreter-only.
- SSE2 only; AVX/AVX-512 are SIGILL.
- No `fork()` (Emscripten has none), so shell pipelines cannot spawn stages;
  `pipe()` itself works.
- A threaded build needs `SharedArrayBuffer`/COOP-COEP for pthreads; a
  single-threaded build works without.
- My glibc-static xorshift binary exited 139 under webix; a pure-syscall asm
  binary ran. libc coverage is not universal.

[measured] A 20M-iteration xorshift loop in a freestanding x86-64 asm binary:

| | Time | Approx. |
| --- | ---: | ---: |
| Native x86-64 | 0.033 s | ~7.9 GIPS |
| Blink/webix wasm32 | 18.50 s | ~14 MIPS |

That is ~560× slower than native on a tight integer loop. Blink is excellent
for “run this one x86-64 Linux CLI tool in a tab” and unsuitable as a
general-purpose machine or game runtime.

### 7.5 WASM JIT limits and the interpreter/JIT trade-off

The constraints are well summarized in v86’s `docs/how-it-works.md`:

- Structured control flow, no arbitrary jumps; stackifier/brtable needed.
- No control over registers across functions; guest registers must live in
  locals of one function or be spilled.
- No mmap; paging must be emulated.
- No patching and no W^X; code must be regenerated as a module, not modified.
- Module generation is slow; there is per-module memory overhead, so
  thousands of modules are impractical.
- wasm32 linear memory is at most 4 GiB; shared memory needs COOP/COEP;
  memory64 is Chrome 133+/Firefox 134+ but **not Safari** as of 2026.
- No signals, no native threads outside Workers, no dlopen, no host
  filesystem.

Performance pattern:

| System | Interpreter | JIT | Ratio |
| --- | ---: | ---: | ---: |
| v86 32-bit, 20k shell loop | 6.237 s | 1.595 s | 3.9× |
| v86_64 64-bit `bench64` | 56.6 MIPS | 634 MIPS | 11.2× |
| kwemu aarch64 | 250–300 MIPS | 1.6–2.3× on real work | — |
| Aero x86-64 (own doc) | ~4.5 MIPS today | 50–150 MIPS mature bound | — |
| Blink wasm32 | ~14 MIPS | none in wasm | — |
| QEMU-wasm | TCI + hot-TB wasm | 28.3 s loop | — |

The lesson is not “JIT always wins”. It is:

- Page/region granularity with guest registers in locals and direct memory
  fast paths is the winning shape (v86/v64/v86_64).
- Block-at-a-time calls with high fixed entry cost lose badly (Aero’s 293 ns
  block entry; 4.5 MIPS today).
- A hybrid interpreter + hot-code compiler is necessary: compiling everything
  is slower for short programs; compiling nothing is too slow for real work.
- For x86, variable-length instructions make page boundaries and
  revalidation harder than aarch64; v86 ends a block before an instruction
  within 15 bytes of a page end. Any new x86 JIT must handle that.

---

## 8. ARM64-on-wasm precedent: what kwemu teaches x86

Unkernel’s kwemu is the strongest existing example of a CPU emulator linked
into a real Linux kernel compiled to wasm. It is aarch64, not x86, but the
lessons transfer.

### 8.1 Design facts

From `.agents/kwemu.md`, `.agents/a64/jit.md`, `src/emu/jitcore.zig`,
`src/a64/tier.zig` [code]/[docs]:

- The kernel (syscalls, scheduler, MMU, ext4, TCP/IP, signals, fork) is
  compiled wasm; only EL0 user code is emulated.
- kwemu walks the kernel’s own page tables; a real Sv48 MMU, not a NOMMU port.
- Decoded blocks: up to 64 instructions inside one page, conditional branches
  are side exits, direct branches inside the page are followed. Blocks never
  depend on a second page.
- JIT: hot blocks compile to wasm modules; guest registers live in i64 locals;
  loads/stores inline a data-TLB fast path; a miss hands the op back to the
  interpreter so faults and SMC are exact.
- Compile threshold: 2^17 retired instructions; 1,024 table slots; 32 KiB
  emit buffer; regions up to 16 blocks; lazy NZCV flags; precise state.
- JIT requires wasm64 builds (`options.jit and builtin.cpu.arch == .wasm64`);
  the default shipped kernel is memory64-lowered to 32-bit memory, and the
  host capability bits say whether the generated code sees 32-bit or shared
  memory.
- Measured: interpreter 250–300 MIPS under Node; JIT 1.6–2.3× on real Alpine
  work; syscalls ~170 ns; fork ~60 µs.

### 8.2 Lessons for x86

1. **Keeping the real kernel is a massive compatibility win.** Syscalls,
   fork, signals, `/proc`, ext4 and TCP/IP behave like Linux because they are
   Linux. A full-system x86 emulator gives this for free too, but pays for
   BIOS/devices; a user-mode x86 front end would reuse Unkernel’s kernel and
   only add the x86 ABI.
2. **The ISA-neutral core is reusable.** `jitcore.zig` handles slots, compile
   policy, module skeleton, regions and the compile window; an x86 front end
   would add `src/x64` decode/ops/emit and an x86 syscall ABI, not a new JIT
   runtime.
3. **Page-local blocks and hand-back are proven.** They preserve precise
   faults and SMC without speculative state.
4. **x86 adds hard problems aarch64 does not have:**
   - Variable-length instructions straddle pages; a block can depend on two
     pages, and revalidation compares up to 15 bytes per instruction.
   - No instruction announces new code (aarch64 has IC IVAU); stores to
     translated pages must be tracked.
   - TSO: plain wasm loads/stores are weaker than x86 ordering on an ARM host;
     this matters for SMP.
   - x87/SSE/AVX state and flags; lazy flags across block boundaries.
5. **wasm64 is not universal.** kwemu’s JIT requires wasm64; Safari does not
   support memory64. A browser product cannot assume it. v86/v64 avoid this
   by keeping the emulator wasm32 and using i64 locals plus a software MMU.
6. **Compile cost matters.** kwemu avoids eager compilation (13 vs 110 MIPS
   in an early experiment) and uses a 2^17 threshold. v86 uses 200k
   instructions per page. Any x86 JIT needs a hotness policy, not
   compile-on-first-execution.
7. **A native x86 front end is feasible but not cheap.** Unkernel’s own
   `.agents/x64.md` lists what is missing: second syscall table, legacy
   syscalls arm64 lacks, `struct stat`, `O_*` differences, packed
   `epoll_event`, `sa_restorer`, `arch_prctl`, clone argument order, x86
   signal frames/regsets. Estimate 9–18 months for a Linux user-mode MVP and
   much longer for broad compatibility. It would not run Windows.
8. **Do not build it for Windows.** Windows needs a full-system PC (firmware,
   ACPI, drivers, GPU) or a Wine layer. kwemu’s kernel is Linux; it does not
   help.

---

## 9. Windows and graphics: the actual hard part

### 9.1 Wine/Proton paths

There are three distinct ways to run Windows apps on a Linux host:

1. **x86-64 Wine under Box64/FEX.** Run the whole x86-64 Wine installation and
   the app through the translator. Works, but pays translation for all of
   Wine, not just the app; startup is 6.7–40× native in the box64 table.
2. **ARM64 Wine + ARM64EC + FEX (Hangover).** Wine itself is native aarch64;
   only the x86-64 application is emulated, and Windows/Wine syscalls leave
   the emulator. Hangover’s README: “we break out of emulation at the win32
   syscall or wine unix call level”; x86-64 uses ARM64EC + FEX; i386 uses
   Box64/FEX. LGPL-2.1. This is the best ARM64-native path.
3. **Full-system Windows in an emulator.** v86/v64/qemu-wasm; no Wine. This
   is the only path that runs the real Windows kernel and drivers, and it is
   what v64’s Windows 8.1 claim uses.

For WebMachine inside Unkernel (aarch64 Linux), option 2 is theoretically
possible: install Hangover/Wine in the Debian guest and run x86-64 PE apps.
It has not been tested here. It still needs a graphics stack.

### 9.2 DXVK/VKD3D need Vulkan; browsers do not have it

- DXVK translates D3D8/9/10/11 to Vulkan. Current releases target Vulkan
  1.3-class drivers; Hangover explicitly warns “DXVK requires a Vulkan 1.3
  driver with certain features”.
- VKD3D-Proton implements D3D12 on Vulkan and lists hard requirements:
  Vulkan 1.3, descriptor indexing with 1,000,000 UpdateAfterBind descriptors,
  `samplerMirrorClampToEdge`, `shaderDrawParameters`,
  `VK_EXT_robustness2`, `VK_KHR_push_descriptor`.
- A browser exposes WebGL2 and WebGPU, not Vulkan. There is no mature
  Vulkan-on-WebGPU implementation. A WebGPU implementation may use Vulkan
  underneath (Chromium/Dawn), but that is not exposed to page JavaScript.
- v64’s Venus virtio-gpu path reaches Vulkan **1.1** for Linux guests, below
  DXVK/VKD3D’s 1.3 requirements.
- Therefore DXVK/VKD3D cannot be the browser Windows graphics plan. Any plan
  that assumes “Wine + DXVK in the browser” is starting from a false premise.

### 9.3 The credible path: paravirtual GPU + WDDM driver → WebGPU

The working shape is:

```
Windows app → D3D9/10/11 → Windows WDDM driver (in guest)
            → paravirtual GPU command stream
            → WebGPU (browser)
```

This is what `v64` claims for Windows 8.1 x64: VMware SVGA II with VMware
Tools 13.1.5 (“VMware SVGA 3D”, WDDM), D3D9 (3DMark06 runs to the end),
D3D10/10.1/11 up to FL11_0 with 8× MSAA, DWM composition. It also has a
“graphics proxy” for Windows 2000/XP OpenGL/D3D8/D3D9 through proxy DLLs and
a guest driver. [claim] `docs/gpu-devices.md`, `docs/glbridge.md`,
`src/app/guest_presets.js` (`windows81 verified: true`).

Aero took the same idea further with a custom AeroGPU WDDM 1.1 driver and a
D3D9/10/11→WebGPU translator, but **no guest driver has ever been compiled**
and the browser desktop is not achieved. Its D3D11 design uses a
geometry-shader-via-compute prepass and tessellation; that is a large,
unproven body of work.

What WebGPU makes hard:

- No geometry or tessellation shader stages; D3D11 titles using them need
  compute prepasses or fallbacks.
- No transform feedback, limited texture formats, no dual-source blending in
  baseline WebGPU, shader compile latency, pipeline creation cost.
- WebGPU availability and limits vary by browser/GPU; software fallback
  (SwiftShader) is slow.
- The guest driver is Windows kernel-mode code; it must be signed/test-signed,
  and VMware Tools binaries have their own EULA/redistribution terms.

### 9.4 What is realistic

| Class | Realistic browser path | Verdict |
| --- | --- | --- |
| DOS, 2D Windows 3.x/9x, office apps | v86/v64 software VGA | Yes |
| Windows 95/98/ME/2000/XP 32-bit games, D3D8/9 | v64 graphics proxy or software; 32-bit only | Plausible; verify titles |
| Windows 8.1 x64, D3D9–11 | v64 VMware SVGA + WebGPU | Claimed; must reproduce |
| Windows 7 x64 | v64 untested; Aero native-only | Unknown |
| Windows 10/11 x64 | none verified | No |
| DX12 / Vulkan 1.3 games | no browser Vulkan | No |
| Modern AAA | no | No |

---

## 10. Compatibility matrix

Status legend: ✅ measured here; 🟡 upstream claim/test, not reproduced;
⚠️ partial/with caveats; ❌ not viable; ❓ unknown.

| Target | Best candidate | Status | Evidence and limits |
| --- | --- | --- | --- |
| MS-DOS 6.22 / FreeDOS | v86, v64 | 🟡 | upstream demos and docs; 16-bit; no 64-bit |
| Windows 3.x | v86, v64 | 🟡 | upstream docs |
| Windows 95/98/ME | v86, v64 | 🟡 | upstream demos; 32-bit; software 2D/3D only |
| Windows NT 4 / 2000 | v86, v64 | 🟡 | upstream guides |
| Windows XP 32-bit | v86, v64 | 🟡 | v64 claims XP, one core; x86_64 CPU switches XP to PAE |
| Windows 7 x64 | v64? | ❓ | v64 says 7 not verified; Aero native-only, browser not achieved |
| Windows 8.1 x64 | v64 | 🟡 | claim: installed image, 1/2/4 cores, D3D9–11 on VMware SVGA + WebGPU |
| Windows 10/11 x64 | none | ❌ | v64 presets unverified; no browser evidence |
| Linux 32-bit | v86, v64 | 🟡 | upstream Linux 4.16/6.8/6.18 claims |
| Linux x86_64 full-system | v64, v86_64 | ✅ | v64 2-core gate pass; v86_64 46 s boot, 634 MIPS |
| Linux aarch64 | Unkernel | ✅ | WebMachine Phase 1; 130 ms SDK boot |
| Android arm64 | v64 | 🟡 | claim: Cuttlefish Android 16, Vulkan/Venus |
| x86-64 Linux CLI tool | box64 in Unkernel | ✅ | 2.3× native compute, 25× node startup; compatibility gaps |
| x86-64 Linux CLI, tiny single process | Blink/webix | ✅ | 14 MIPS, 560× slower, no fork, SSE2 |
| DOS games | v86/v64 | 🟡 | upstream; sound/OPL limitations |
| Win9x games (D3D8/9) | v64 graphics proxy | 🟡 | showcase titles; not independently reproduced |
| DX9/10/11 games | v64 Win8.1 + WebGPU | 🟡 | 3DMark06 claim; driver/EULA/GPU limits |
| DX12 / Vulkan 1.3 games | none | ❌ | no browser Vulkan; Venus 1.1 only |
| Windows apps via Wine | Hangover/FEX on aarch64 | 🟡 | inside Unkernel untested; DXVK needs Vulkan 1.3 |

---

## 11. Recommendation: a staged, gated plan

### 11.1 Principles

- **Reuse a proven full-system emulator; write only the adapter.** A new x86
  CPU/JIT is the most expensive and least differentiated part.
- **Two backends, one contract.** Unkernel stays the fast aarch64 Linux
  backend; a v86-lineage backend serves x86/full-system. Extend
  `BackendId` and `MachineCapabilities` rather than contorting Unkernel.
- **Measure at every gate.** A compatibility claim needs a test image, a
  command and a result; “it should work” is not a milestone.
- **Separate CPU from graphics.** The CPU is now credible; D3D→WebGPU is the
  risk. Do not couple the Windows CPU gate to the game gate.

### 11.2 Stage 0 — two-week spike (do this first)

Deliverable: a throwaway page that boots Alpine x86_64 in `v64` and in
`v86_64`, runs the 20k loop, and saves/restores a snapshot. No SDK changes.

Pass criteria:

- `uname -m` = `x86_64`.
- Login within 90 s in Chromium on the CI host.
- 20k shell loop < 3 s (or a recorded baseline; do not hardcode a machine
  speed).
- Snapshot restore returns to the same screen hash and shell state.
- License/notice audit passes.

If the spike fails on `v64`, try `v86_64`; if both fail, stop and reassess
before writing any CPU code.

### 11.3 Stage 1 — x86-64 Linux backend MVP (3–5 weeks)

Deliverable: `v64` behind `@wirtualize/webmachine` as `backend: "v64"`:
boot from an ISO/disk image, serial console, keyboard/mouse, canvas display,
`exec` via serial, `stats`, `stop`.

Acceptance tests:

- `tests/browser/x86-boot.spec.ts`: boot Alpine 3.24 x86_64, login, run
  `uname -m` and a checksum command; assert x86_64 and correct sum; screenshot
  non-black; time budget.
- `tests/bench/x86-loop.mjs`: 20k loop; record ms and MIPS; fail on a
  regression beyond a declared threshold.
- `tests/x86/snapshot.spec.ts`: save at shell, reload, restore, assert prompt
  and a file’s contents.
- `tests/x86/disk.spec.ts`: write a file, reload the page, assert persistence
  (IndexedDB/OPFS).
- 32-bit regression: upstream v86 images (`linux.iso`, FreeDOS, Windows 98 if
  available) still boot.

Reuse: `v64` CPU/devices/BIOS/API (BSD-2). Write: adapter, image manifest,
hosting/range loader, UI panel, tests, telemetry.

### 11.4 Stage 2 — legacy 32-bit Windows and DOS (3–4 weeks)

Deliverable: FreeDOS and at least one Windows 9x/2000 image boot to a usable
desktop in the browser, with input, sound optional, and a documented image
recipe.

Acceptance tests:

- FreeDOS boots; `VER` prints the expected version; a known DOS program runs.
- Windows 98/2000 boots to desktop; a known 32-bit app runs; screenshot.
- 32-bit v86 test suite subset passes; no regression in upstream v86 behavior.
- Image provenance and licensing documented; no copyrighted image committed.

### 11.5 Stage 3 — infrastructure (4–6 weeks, can overlap)

- Persistent disks (IndexedDB first, OPFS later) with quota/eviction handling.
- Snapshot streaming and size/time measurements.
- Wisp/fetch networking with explicit opt-in; no ambient egress.
- Worker/COOP-COEP mode; 2-core support; Firefox compatibility.
- Framebuffer/scanout path and input mapping; audio if the image needs it.
- Capability reporting: `arch: "x86_64"`, `smp`, `gpu`, `sound`, `snapshot`.

### 11.6 Stage 4 — Windows 8.1 x64 + WebGPU gate (3–6 weeks, decisive)

This is the gate that decides whether WebMachine has a modern-Windows story.

Preconditions: a legally obtained Windows 8.1 x64 image with a test account;
a browser with WebGPU (Chromium first); VMware Tools/SVGA driver available
under its license; `x86_64-w64-mingw32-gcc` and `i686-w64-mingw32-gcc`
for the native and WOW64 probes.

Run `v64`’s own harness:

```sh
WIN_IMAGE=/path/to/windows8.img \
WIN_CORES=2 WIN_MEMORY_MB=2048 X64_JIT=1 \
WIN_GRAPHICS_ADAPTER=vmware_svga WIN_GPU_RENDERER=chrome \
WIN_STOP_AT_DESKTOP=1 \
node tests/x64/windows_boot.mjs
```

Pass criteria:

- Desktop screenshot non-black; boot-to-desktop time recorded (target: a few
  minutes on the CI host, not tens).
- `PROBE64.EXE` and `PROBE32.EXE` pass (native x64 and WOW64).
- D3D11 adapter reports FL11_0; `3DMark06` runs to the end (or an equivalent
  D3D11 sample); frame time recorded.
- 1/2/4-core boot; snapshot/restore at desktop; 20-minute soak with no host
  error.
- No claim of Windows 7/10 support from this gate.

If it passes: `v64` is the x86 backend and the Windows/gaming roadmap can
proceed. If it fails: keep `v64`/`v86_64` for Linux and legacy 32-bit, and
treat modern Windows as research, not a product commitment.

### 11.7 Stage 5 — game compatibility (3–6 months)

- Build a reproducible matrix of 10–20 titles across DOS, Win9x, XP and
  Win8.1, with image provenance, settings and measured frame time.
- Start with 2D/D3D8/D3D9; only then D3D10/11.
- Do not promise DX12/Vulkan/modern AAA.
- Track driver/EULA/Windows licensing per title.

### 11.8 Stage 6 — native x86-64 front end in kwemu (research, 9–18 months)

Only if all of these are true:

- x86-64 Linux workloads are a core product requirement, not a demo.
- box64’s startup/compatibility gaps are the measured bottleneck.
- A second syscall ABI and signal-frame implementation is funded.

Then add `src/x64` to kwemu: decoder, ops, lazy flags, SSE/AVX, page-straddle
and SMC tracking, TSO, x86-64 syscall table, `struct stat`/`epoll`/`clone`
differences, signal frames. Reuse `jitcore.zig`, the kernel, the MMU and the
device model. This would not run Windows; it is a faster Linux user-mode path,
not a full-system backend.

### 11.9 What not to do

- Do not port Box64/FEX to wasm; it is a rewrite with no signals/mmap/W^X.
- Do not use Aero (no license, unvalidated, 4.5–150 MIPS).
- Do not use QEMU-wasm as the primary backend (18× slower, GPL, open bugs).
- Do not use Blink/webix as a general machine (no fork, 560× slower).
- Do not write a new x86-64 JIT before testing `v64`/`v86_64`.
- Do not claim Windows 7/10/11 support from a Windows 8.1 gate.

---

## 12. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| `v64` is young, broad, single-maintainer | Regressions, security, abandoned project | Pin SHA, vendor build artifacts with hashes, run its gates, keep `v86_64` fallback, budget for forking |
| `v86_64` is very new (2 stars) | Unknown 32-bit regressions | Run upstream v86 32-bit suite; use only for Linux if needed |
| Windows images/drivers are licensed | Cannot ship images; VMware Tools EULA | User-supplied images; document provenance; no copyrighted images in repo |
| WebGPU availability/limits | Windows 3D fails on some browsers/GPUs | Feature-detect, fall back to 2D, Chromium first, test SwiftShader |
| 4 GiB wasm32 / memory64 gaps | Large Windows guests fail; Safari lacks memory64 | v64 extended RAM (host-backed) up to 36-bit; cap guest RAM; document |
| SMP/COOP-COEP | 2/4-core mode unavailable without headers | Cooperative mode fallback; set headers in dev/prod |
| Security of untrusted images | Full-system emulator attack surface | Sandbox in worker, no ambient network, image allowlist, fuzzing, CSP |
| Performance on low-end devices | Unusable interactive experience | Measure on mid-range hardware; target 2D/old titles first |
| License notices (BSD/LGPL/GPL) | Compliance failure | Generate THIRD_PARTY_NOTICES from pinned trees; legal review |
| “AI-generated” provenance | Audit/maintenance uncertainty | Treat as third-party code; independent tests, no blind trust |

---

## 13. Open questions

1. Does `v64`’s Windows 8.1 x64 claim reproduce on a clean machine and a
   legally obtained image? What is boot-to-desktop and 3DMark06 on a real GPU
   and on SwiftShader?
2. Does Windows 7 x64 boot on `v64` even though it is “not verified”? Windows
   8.1 working makes this plausible; it is a one-week experiment, not a
   commitment.
3. How do `v64` and `box64`-in-Unkernel compare on a common x86-64 workload
   (CoreMark, zstd, Python startup)? Which wins for CLI tools vs long compute?
4. Does `v64`’s 2-core parallel mode (Workers + SAB) work in Chromium with
   COOP/COEP, and what is the scaling on 4 cores?
5. What is the snapshot size/time for a 2 GiB Windows guest, and does it fit
   IndexedDB/OPFS quotas?
6. Can `v64` stream multi-GB Windows ISOs with Range requests without
   excessive memory, and can it persist a disk overlay?
7. How does `v64` behave in Firefox and Safari (WebGPU, COI, memory64)?
8. What is the actual security boundary of a wasm full-system emulator
   against a malicious image? Has anyone fuzzed the v86/v64 device model?
9. Can Hangover/Wine run inside Unkernel’s aarch64 Debian guest, and what
   does it need for graphics? (Probably not worth it if `v64` works.)
10. Is there a Vulkan-on-WebGPU path worth funding, or is WDDM→WebGPU the
    only viable route for the next two years?

---

## Key facts

- **v86 upstream is 32-bit only** (Pentium 4-level + SSE3, no 64-bit, no SMP,
  no AVX), BSD-2. Measured: Linux boot 2.14 s JIT / 4.81 s interpreter; 20k
  shell loop 1.595 s / 6.237 s.
- **Two 2026 v86 forks added x86-64.** `v64` (`speedyHKjournalist`, `bc033e2`)
  passed a 2-core x86-64 Alpine 3.24 gate here: login 67.7 s, all 64-bit and
  32-bit probes at 70.7 s. `v86_64` (`portlandhodl`, `c394574`) booted Alpine
  3.19 x86_64 in 46 s and measured 634 MIPS (64-bit JIT) / 56.6 MIPS
  (interpreter).
- **`v64` claims Windows 8.1 x64 with D3D9–11 via VMware SVGA II + WebGPU**,
  1/2/4 cores, from an installed image. Not independently reproduced here;
  Windows 7/10 are explicitly not verified. This is the decisive gate.
- **QEMU-wasm is not competitive:** Alpine x86_64 boot 56.4 s, 20k loop 28.3 s
  (vs 1.5 s on `v64`), GPL-2.0 QEMU plus experimental wasm TCG, open
  correctness bugs (#52–#54, #47–#50).
- **Aero is unusable:** the current repo is “Windows 7 in the browser”, not an
  x86-64 translator; no license; browser desktop not achieved; JIT not the
  validated path; its own docs measure ~4.5 MIPS today and bound the design at
  50–150 MIPS, with 500 MIPS “not reachable by x86-to-WASM translation”.
- **Box64/FEX cannot be ported to wasm32 without a rewrite:** guest pointers
  are host pointers, 4 GiB address space, W^X, signals, mmap/mprotect/dlopen,
  and they emit ARM64/RV64, not wasm. Use them inside the aarch64 Unkernel
  guest: box64 is 2.3× native compute but 6.7–40× on startup-heavy work.
- **Blink/webix is a user-mode x86-64 interpreter in wasm32:** 23/23 tests,
  14 MIPS, ~560× slower than native on a tight loop, no fork, SSE2 only. Good
  for single CLI tools, not a machine.
- **WASM constraints are structural:** structured control flow, no arbitrary
  codegen/patching, no mmap, no signals, 4 GiB wasm32, memory64 absent in
  Safari, module-compile overhead. Page/region JITs with locals and direct
  memory win; block-at-a-time translation loses.
- **Windows graphics is the real blocker:** browsers have WebGL2/WebGPU, not
  Vulkan; DXVK/VKD3D need Vulkan 1.3-class features. The only credible path
  is a paravirtual GPU + Windows WDDM driver → WebGPU (v64 claims it; Aero
  never compiled its driver).
- **Recommendation:** use `v64` as the x86/x86-64 full-system backend, keep
  Unkernel for aarch64 Linux, expose box64 for x86-64 Linux user binaries,
  gate Windows/gaming on an independent Windows 8.1 x64 reproduction, and do
  not write a new x86-64 JIT.

---

## Recommended next experiment

**Reproduce the Windows 8.1 x64 claim on `v64`, because it is the single
result that decides whether WebMachine has a modern-Windows path.**

Use a clean clone at `bc033e2`, a legally obtained Windows 8.1 x64 image with
a known test account, Chromium with WebGPU, and `v64`’s own harness:

```sh
git clone https://github.com/speedyHKjournalist/v64
cd v64
git checkout bc033e209fe7add85f6f66a0b29d8c23ea896eeb
make build/v86-debug.wasm      # the default harness uses src/main.js + debug wasm
# or: make all && TEST_RELEASE_BUILD=1 node tests/x64/windows_boot.mjs

WIN_IMAGE=/path/to/windows8.img \
WIN_CORES=2 WIN_MEMORY_MB=2048 X64_JIT=1 \
WIN_GRAPHICS_ADAPTER=vmware_svga WIN_GPU_RENDERER=chrome \
WIN_STOP_AT_DESKTOP=1 \
node tests/x64/windows_boot.mjs
```

Record, with timestamps and screenshots:

1. boot-to-desktop wall time;
2. `X64_WIN_PROBE_OK` for the native x64 and WOW64 probes;
3. D3D11 feature level (expect FL11_0) and the adapter name;
4. `3DMark06` completion and frame time, or a minimal D3D11 sample if 3DMark06
   is unavailable;
5. 1/2/4-core boot and snapshot/restore at desktop;
6. host CPU/memory and whether the run used a real GPU or SwiftShader.

**Pass:** desktop renders, both probes pass, D3D11 FL11_0 is reported, the 3D
workload completes, 4-core and snapshot work, and the run is reproducible from
a clean checkout. Then `v64` becomes the x86 backend and Stage 1 can proceed.

**Fail:** keep `v64`/`v86_64` for Linux and legacy 32-bit, and do not promise
modern Windows. The fallback experiment is the already-passing two-core
x86-64 Linux gate plus a 4-core/parallel run; that still gives WebMachine a
credible x86-64 Linux machine without a Windows claim.

Either result is useful: the CPU question is now answerable with existing
code; the remaining uncertainty is Windows and graphics, not x86 execution.
