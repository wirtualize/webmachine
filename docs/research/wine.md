# Wine, Proton and Steam on WebMachine

Status: research report, 2026-11-28. Read-only investigation plus this file.
No other WebMachine file was changed. Written against `main` at `1a525ae`.

Scope: what Wine is and is not, how 32-bit and 64-bit Windows programs reach an
aarch64 Linux guest, what Proton actually requires, whether either can run
unmodified in a browser, what v64's Windows path really proves, and a staged,
testable Phase 5 plan. It separates what was measured here from upstream claims
and says where an image, credential or browser capability is missing.

Companion documents: `ARCHITECTURE.md`, `ROADMAP.md` (Phase 5),
`docs/research/x86-strategy.md` (sections 6, 9, 11.6),
`docs/research/webgpu.md` (sections 4.5, 5d), `docs/decisions/0002-x86-backend.md`.

Evidence tags, as in the companion reports:

- **[measured]** — run in this environment, result quoted.
- **[code]** — read from source, headers or type definitions.
- **[docs]** — upstream prose, specification or release note.
- **[claim]** — an upstream compatibility or performance statement not
  reproduced here.

Artifacts examined:

| Artifact | Identity |
| --- | --- |
| WebMachine tree | `main` at `1a525ae` (2026-11-28) |
| Unkernel | `pithings/unkernel` `bc6e5ba6a06f6fd729a240d8774ec84c8e8dca66`; pinned SDK `0.2.0-261127-3b71fa5` |
| v64 | `speedyHKjournalist/v64` `bc033e209fe7add85f6f66a0b29d8c23ea896eeb` (2026-11-22) |
| Box64 | `ptitSeb/box64` `21cf1b4f98c5f0975b191bb2dea8e0961db2d46f` (2026-11-27) |
| Hangover | `AndreRH/hangover` `56e385b7ff490edd281b288f420677093563560b` (2026-08-28) |
| FEX | `FEX-Emu/FEX` `d663eb8ed82f76b40a20d35b886f17e9f5b067a0` (2026-11-27) |
| DXVK | `1011dd97474a1c8c2608f3466429e4df45b36b7c` (2026-11-26) |
| VKD3D-Proton | `71cae091b06571e51446cf2a937f0b04c237c04d` (2026-11-25) |

---

## 0. Bottom line

1. **Wine is not an emulator.** It reimplements the Windows API on a POSIX
   host. Proton is a Valve Wine fork plus a graphics stack that translates
   Direct3D to Vulkan, a media stack, synchronization patches, and a Steam
   runtime. All of it is native Linux userspace; a browser page cannot execute
   it. It must run inside a guest. **[docs]** **[code]**
2. **v64's Windows path is not Wine.** It boots a real Windows kernel and uses
   a paravirtual VMware SVGA II (or virtio-gpu) device with the real Windows
   WDDM driver, then translates the device's command stream to WebGPU. That
   bypasses Wine entirely. **[code]** `v64/docs/gpu-devices.md`,
   `v64/tests/x64/windows_boot.mjs`.
3. **The only route that runs Wine/Proton components is Unkernel Linux +
   Wine.** Native aarch64 Wine runs ARM64 PE programs; x86 and x86-64 Windows
   programs need FEX/Hangover (best ARM64-native shape) or x86-64 Wine under
   Box64 (easiest to try). A Wine smoke measurement now exists: native
   `ARM-42` in 506 ms median and `X64-42` under Box64 in 42.3 s median (83.7×
   native) inside the Debian guest; see §6. Box64's measured cost inside
   Unkernel (2.3× on compute, 25–40× on process startup) makes Wine's
   process-heavy startup the first risk, before graphics. **[measured
   upstream]** **[measured here]**
4. **Graphics is the ceiling for Path B.** Unkernel exposes virgl on WebGL2
   (GL 2.1 / GLES 3.0 class) and a Vulkan 1.2-reporting subset, not a Vulkan
   1.3 driver. DXVK and VKD3D-Proton therefore cannot run. Wine's own wined3d
   can target OpenGL 2.1 for D3D9-class content; D3D10/11 via wined3d needs
   more GL than Unkernel has today. **[docs]** **[code]**
5. **Steam is a separate, much larger gate than Wine.** The official Linux
   client is an x86-64 ELF and still requires 32-bit i386 glibc, a CEF/Chromium
   UI, GPU process, network, and 5 GB+ of storage. On aarch64 that means Box64
   plus its experimental box32, and in a browser it also means the Wisp
   network limits and IndexedDB quotas. Anti-cheat is out for Wine; a real
   Windows guest can load a kernel driver in principle, but vendors commonly
   block VMs and this is not a supported platform. **[docs]** **[claim]**
6. **Recommended next step:** a Wine smoke gate in Unkernel's Debian image,
   native aarch64 Wine first and x86-64 Wine under Box64 second, measured. If
   the native gate fails, Wine-on-Unkernel is the blocker. If the x86-64 gate
   fails, capture the exact Box64/Wine error before trying Hangover/FEX.
   Graphics and Steam come only after that. Details in §6.

---

## 1. Wine architectures

### 1.1 Loaders, wine32/wine64, and the two WoW64 modes

Windows has a 32-bit compatibility layer called WOW64. Wine historically
mirrored it with two Unix loaders:

| Model | What runs | Host libraries | State |
| --- | --- | --- | --- |
| **Old WoW64** | 32-bit Windows app inside a 32-bit Unix process (`wine32`), 64-bit app in a 64-bit process (`wine64`) | Needs 32-bit libc and 32-bit graphics/audio libraries in addition to 64-bit ones | Long-standing default; still what many distro packages mean by `wine32`/`wine64` |
| **New WoW64** | 32-bit PE code runs inside a 64-bit Unix process; 32-bit Windows calls are thunked to 64-bit Unix calls | Only 64-bit Unix libraries | Experimental in Wine 9.0; considered fully supported with feature parity in Wine 11.0 |

Sources: Wine 9.0 announcement
(<https://www.winehq.org/announce/9.0>), Wine 10.0 announcement
(<https://list.winehq.org/hyperkitty/list/wine-announce@list.winehq.org/message/JN2HC7JA7DUGMRJBAD7RPYLE65K3MAFQ/>),
Wine 11.0 announcement
(<https://list.winehq.org/hyperkitty/list/wine-announce@list.winehq.org/message/MXULWEMXQ5C24UEJ2STHPIUHNOZ7AZPQ/>).
Wine 11.0 removes the separate `wine64` loader; one `wine` loader selects the
mode from the binary, and `WINEARCH=wow64` can force the new mode on an
existing 64-bit prefix. **[docs]**

This matters on aarch64 because "no 32-bit libraries" removes the need for an
armhf/i386 Unix userland, but it does **not** remove the need to emulate 32-bit
x86 instructions. The CPU emulation problem is separate.

### 1.2 ARM64EC and hybrid modules

Wine 10.0 made ARM64EC a first-class architecture and implemented the 64-bit
x86 emulation interface: Wine itself runs as native ARM64/ARM64EC, and only the
application's x86-64 code is emulated by an external library named in
`HKLM\Software\Microsoft\Wow64\amd64`. FEX implements that interface. Hybrid
ARM64X modules can mix ARM64EC and plain ARM64 in one binary. **[docs]**
(Wine 10.0 announcement, above.)

This is the architecture Hangover uses: native aarch64 Wine, with the x86/x64
application inside an emulator DLL. Hangover's README says it "break[s] out of
emulation at the win32 syscall or wine unix call level", so Windows and Unix
calls execute natively and only application instructions are translated.
**[docs]** `hangover/README.md`.

### 1.3 The five practical ways to run a Windows program on aarch64

| Path | What is emulated | What is native | Evidence / status |
| --- | --- | --- | --- |
| **Native ARM64 Wine** | Nothing extra (guest-native aarch64) | Wine + ARM64 PE app | Runs only ARM64 PE applications. Useful as an integration gate, not for x86 software. |
| **x86-64 Wine under Box64** | The whole Wine installation and the app | Box64 translates x86-64 to ARM64 | Box64's `docs/WINE.md` documents x86-64 Wine, Wine WOW64, and Box32/i386 caveats. **[docs]** |
| **ARM64 Wine + ARM64EC + FEX (Hangover)** | Only the x86-64 application | Wine, Unix calls, Windows syscalls | Hangover README; Wine 10 emulation interface; FEX. Best ARM64-native shape. **[docs]** |
| **ARM64 Wine + WOW64 + Box64 `wowbox64.dll`** | 32-bit application | Wine + Unix calls | Hangover README: `wowbox64.dll` is the default for i386. Box64's own WINE guide says ARM64EC support is still planned, so 64-bit uses FEX, not Box64. **[docs]** |
| **Proton ARM64EC build + FEX** | x86/x64 game | Proton/Wine ARM64EC | Proton 11 ships ARM64EC builds and a FEX submodule; it is tied to the Steam runtime. **[docs]** |

"Native" in this table means native to the guest's aarch64: no extra x86
translation layer. Inside WebMachine every guest instruction still runs
through kwemu (aarch64 → wasm), so "native ARM64 Wine" is still emulated by
the host; it just avoids stacking a second translator on top.

Box64 is not a full-system emulator: it maps the guest address space into the
host, translates basic blocks, wraps native libraries, and relies on
`SIGSEGV`/`mprotect` for self-modifying code. FEX translates through an IR and
requires a 48-bit host address space and signal delivery. Neither can be
compiled to wasm without a rewrite; the existing report explains why (address
space, W^X, signals, `mmap`, `dlopen`). **[docs]**
`docs/research/x86-strategy.md` §6.

### 1.4 What actually works, and what it costs

**Box64 on Linux.** Box64's guide lists four Wine variants: x86 Wine (needs a
32-bit Unix environment, or experimental Box32), x86-64 Wine, x86-64 Wine
WOW64 (runs both x86 and x64 Windows programs without a 32-bit Unix
environment), and ARM64 Wine WOW64 (needs a `cpu.dll`/ARM64EC for x86 code).
It recommends DXVK for 32-bit performance under Wine WOW64 because WineD3D is
"pretty bad" there. **[docs]** `box64/docs/WINE.md`.

**Inside Unkernel.** Box64 is already installed and measured in the Debian
image, behind `binfmt_misc`. The upstream measurements (i7-10700K, Node 24,
JIT on, 2 GiB) are the best numbers available for the layered path:

| Workload | Native aarch64 (ms) | Box64 (ratio) | qemu-user (ratio) |
| --- | ---: | ---: | ---: |
| CoreMark, 3000 iterations | 1,326 ms | 2.3× | 5.8× |
| SSE float loop | 192 ms | 2.1× | 44× |
| zstd -3, 8 MiB | 526 ms | 2.4× | 11× |
| xz -6, 1 MiB | 2,083 ms | 1.9× | 5.4× |
| sqlite | 3,039 ms | 2.4× | 9.5× |
| `python3 -c pass` | 238 ms | 6.7× | 60× |
| `node -e 0` (Node 22) | 356 ms | 25× | 58× |
| dash spawning 40 `true` | 66 ms | 40× | 475× |

Source: `unkernel/.agents/x64.md` (upstream measurement, 2026-11-25).
**[measured upstream]** The same document records compatibility gaps:
TLSDESC relocations fail, wrapped libraries lag Debian's, Box32/i386 is weak,
and the OpenSSL CLI does not run.

The important number for Wine is not CoreMark. Wine is a process-spawning
program: the loader starts `wineserver`, `services.exe`, `explorer.exe`,
possibly `winedevice.exe`, then the application. A 25–40× per-process cost is
the dominant risk, before any D3D work. There is **no Wine-specific
measurement** in this repository, so this report does not claim one.

**Hangover.** Its benchmark page compares "box64+wine" (the whole Wine
installation under Box64) with Hangover's emulator DLLs on a Raspberry Pi 400
and a yquake2 timedemo; it states that only emulating the application is
faster, especially visible in `yquake2`. The page presents PNG diagrams, not a
text table, so no FPS value is quoted here. **[docs]**
`hangover/benchmarks/readme.md`.

**Layering inside Unkernel.** An x86-64 Windows program would be translated
twice: Box64/FEX emits ARM64, then kwemu translates ARM64 to wasm. The
aarch64 baseline itself is emulated: kwemu's interpreter measured 250–300 MIPS
under Node, with a JIT 1.6–2.3× faster on real Alpine work. **[measured
upstream]** `docs/research/x86-strategy.md` §8.1. No one has measured
Box64 + kwemu + Wine end to end. Treat estimates as multiplicative and
untrusted; do not put them in a compatibility claim.

---

## 2. Proton

### 2.1 Components

Proton is not a single program. The Proton 11.0 tree contains:

| Component | Role | License |
| --- | --- | --- |
| **Wine** (Valve fork) | Windows API, PE loader, `wineserver`, X11/Wayland drivers | LGPL-2.1-or-later |
| **DXVK** | D3D8/9/10/11 → Vulkan | zlib |
| **VKD3D-Proton** | D3D12 → Vulkan | LGPL-2.1 |
| **vkd3d** | Upstream D3D12 implementation | LGPL-2.1 |
| **dxvk-nvapi** | NVAPI over Vulkan | MIT/BSD-style |
| **FEX** | x86-64 emulation for ARM64EC builds | MIT |
| **GStreamer / FFmpeg** | Media decode and presentation | LGPL/GPL components |
| **Wine Mono, Xalia** | .NET and accessibility | MIT/LGPL |
| **Steam Linux Runtime** | Container/runtime around Proton | mixed/proprietary pieces |

The Proton changelog for 11.0 lists Wine 11.0, DXVK 2.7.x, VKD3D-Proton
3.0-alpha, vkd3d 2.1, dxvk-nvapi 0.9.2, Wine Mono 11.x, Xalia 0.5, and FEX
2605–2610 for ARM64EC builds. **[docs]**
<https://github.com/ValveSoftware/Proton/wiki/Changelog/>. The 11.0 tree also
contains `toolmanifest_arm64.vdf` and a FEX submodule. **[code]**
<https://github.com/ValveSoftware/Proton/tree/proton_11.0>.

FAudio is the accuracy-focused XAudio2/X3DAudio/XAPO/XACT3 reimplementation
used by FNA and historically by Proton (Proton 3.16 switched XAudio2 to
FAudio). It is not a separate submodule in the Proton 11.0 tree; modern Wine
ships its own XAudio2 DLLs and media plumbing. **[docs]**
<https://github.com/fna-xna/faudio>.

### 2.2 Dependencies

**Graphics.** DXVK translates D3D8–11 to Vulkan and expects a modern Vulkan
driver. Hangover's own instructions warn that "DXVK requires a Vulkan 1.3
driver with certain features". VKD3D-Proton's README is explicit:

- Vulkan 1.3;
- descriptor indexing with at least 1,000,000 `UpdateAfterBind` descriptors of
  every type except uniform buffer;
- `samplerMirrorClampToEdge`;
- `shaderDrawParameters`;
- `VK_EXT_robustness2`;
- `VK_KHR_push_descriptor`;
- recommended: `VK_EXT_image_view_min_lod`,
  `VK_EXT_mutable_descriptor_type`, `VK_EXT_descriptor_buffer`.

Sources: `hangover/README.md`; `vkd3d-proton/README.md` (pinned commit).
**[docs]** **[code]**

**System services.** Wine needs a POSIX process environment, not just a CPU:

- `wineserver`, a single-threaded daemon that provides Windows-kernel-like
  object management, process/thread state, synchronization and window
  management, reached over a Unix domain socket in `/tmp/.wine-<uid>` and
  backed by shared memory. **[docs]**
  <https://github.com/wine-mirror/wine/blob/master/server/wineserver.man.in>,
  Wine Developer's Guide.
- Threads, futexes, `mmap`, `mprotect`, `dlopen`, `/proc`, Unix signals.
- An X11 or Wayland compositor for `user32`/`gdi32` unless the program is
  console-only.
- A writable prefix (`~/.wine`) and a filesystem with Unix permissions and
  locking.

**Synchronization.** Historically Wine used `wineserver` RPC for every
synchronization object. Proton shipped esync (eventfd + shared memory) and
fsync (futex2) patches; Wine 11.0 uses the Linux `ntsync` module when available
(kernel 6.14+) and Proton 11.0 makes ntsync the default. **[docs]** Wine 11.0
announcement; Proton changelog; ArchWiki Wine synchronization section
<https://wiki.archlinux.org/title/Wine>.

**Runtime.** Proton is normally launched by the Steam client inside the Steam
Linux Runtime (pressure-vessel/bubblewrap, namespaces, a pinned userland). It
is not a standalone library that a web page can import. **[docs]**
Proton README; Steam Linux Runtime documentation.

### 2.3 Why Proton cannot run unmodified in a browser

There are five independent blockers, and fixing one does not fix the others:

1. **No native ELF execution.** A browser page cannot execute Wine, Proton or
   the Steam client. They must run inside a guest Linux (Path B) or a guest
   Windows (Path A). This is a platform fact, not a Wine limitation.
2. **No Vulkan.** DXVK and VKD3D-Proton require Vulkan 1.3-class features.
   Browsers expose WebGL2 and WebGPU, not Vulkan. Chromium may use Vulkan
   internally in Dawn, but that is not exposed to page JavaScript. Unkernel's
   kwvk reports API 1.2 with a subset; v64's Venus reaches Vulkan 1.1. None
   meets VKD3D-Proton's requirements. **[docs]** `docs/research/webgpu.md`
   §4.5.
3. **Host integration.** `wineserver` uses Unix sockets and shared memory;
   Wine uses POSIX threads, futexes, signals, `mmap` and `dlopen`; the window
   driver needs X11 or Wayland. These are real inside a Linux guest, but they
   are not browser APIs. Unkernel models them because it runs a real Linux
   kernel; the browser alone does not.
4. **Container and client.** Proton's supported deployment is the Steam
   runtime plus the Steam client, with namespaces, mounts and a proprietary
   client/CEF. That stack is not designed to be embedded in a page or a
   single-process wasm VM.
5. **Storage, network and trust.** Proton prefixes and games are multi-GB;
   the browser has quota/eviction and no ambient TCP/UDP; the Steam client
   expects long-lived connections, CDN downloads and authentication. Anti-
   cheat and DRM add kernel drivers or privileged services that Wine cannot
   host.

The conclusion is not "Wine is impossible in a browser". It is "Wine is
possible **inside a Linux guest**; Proton's Vulkan-based graphics stack is not
possible until the guest has a Vulkan 1.3 driver, and a browser will not give
it one."

### 2.4 Which Proton components could be replaced by paravirtual devices / WebGPU

| Proton component | Browser-era replacement | Status |
| --- | --- | --- |
| DXVK / VKD3D-Proton (D3D→Vulkan) | Guest WDDM driver → paravirtual SVGA/GX command stream → WebGPU (Path A, real Windows), or Wine wined3d → OpenGL → virgl → WebGL2 (Path B) | Path A exists in v64 but D3D compatibility is unverified; Path B caps at GL 2.1/GLES 3.0. D3D12 has no path. |
| Wine's Vulkan backend | Unkernel kwvk (Vulkan subset → WebGPU/Naga) or v64 Venus (Vulkan 1.1) | Too small a subset for DXVK/VKD3D; enough for `vkcube`, some compute and SDL/GTK Vulkan apps. |
| FAudio / XAudio2 | Wine XAudio2 → guest ALSA → Unkernel `/dev/dsp` → Web Audio | Already implemented in WebMachine for guest ALSA; not tested with Wine. |
| esync / fsync / ntsync | `wineserver` (works, slower), or add ntsync/futex2 to Unkernel's kernel, or use esync eventfd patches | Unkernel's tree shows no ntsync/futex2 implementation; Wine would fall back. |
| Wine window driver | Wine Wayland driver → Unkernel `wland` relay → page windows, or X11 → Xvfb → guest framebuffer | Unkernel upstream has `wland`; WebMachine does not expose it yet. Xvfb/fbdev is the simpler test path. |
| Wine `wineserver` IPC | Real guest Linux kernel sockets/shared memory | Works inside Unkernel by construction; no browser replacement needed. |
| Steam runtime / CEF | None | Out of scope for a browser page; see §4. |

---

## 3. The two credible WebMachine paths

### 3.1 Path A — v64 full-system Windows with a paravirtual GPU

This is not a Wine path. v64 boots a real Windows kernel, real drivers, and
the real Windows API. The graphics shape is:

```
Windows app → D3D9/10/11 → Windows WDDM driver (VMware SVGA 3D or viogpudo)
            → SVGA/virtio-gpu command stream
            → WebGPU (page)
```

**What is in the source.** v64 has real device and translation code:
`graphics_adapter: "vmware_svga"` (PCI `15AD:0405`) and `"virtio_gpu"`
(`1AF4:1050`), frozen capability levels (`vgpu9`, `gb9`, `dx10`, `dx10.1`,
`dx11`, `dx11-full`, `virgl`, `virgl43`, `venus`, `gfxstream`), a D9WG
executor for legacy D3D8/9, GX for D3D10/11, and a WebGPU host. **[code]**
`v64/src/graphics_adapters/`, `v64/docs/gpu-devices.md`.

**What the committed Windows gate actually asserts.** `tests/x64/windows_boot.mjs`
boots a user-supplied Windows image read-only with a RAM overlay, signs in,
reaches the desktop, and runs `PROBE64.EXE` and `PROBE32.EXE` (native x64 and
WOW64). Its assertions are CPU/probe assertions: zero failures, expected
processor topology, a top-down allocation above 4 GiB, optional AVX state,
optional `CPULOAD32` rounds. It can also attach a second disk (`WIN_HDB`) with
3DMark06 and drive it with `WIN_SETUP`/`launch`, but the committed test does
**not** assert a D3D frame, a 3DMark score, or a pixel result. **[code]**
`tests/x64/windows_boot.mjs` lines 1535–1561. The `windows81` preset's
`verified: true` is therefore a boot/desktop/CPU claim, not a D3D claim.
**[code]** `v64/src/app/guest_presets.js` line 126.

**What v64 claims and measures.** Its own `docs/x86-64.md` records:

- Windows 8.1 Pro x64 boots to the desktop on 1/2/4 cores and passes the
  native and WOW64 probes. **[claim]** (not reproduced here).
- First boot to the desktop: **166–217 s** on a loaded 10-core Mac (median
  175 s of five), 32.0 billion retired instructions, 98.4% 64-bit code.
  **[measured upstream]**
- Windows 8.1 averages about **180 MIPS** during boot on one core.
  **[measured upstream]**
- 3DMark06 on VMware SVGA at `dx11-full`, from a saved state 90 s into game
  test 1: **2,400–5,600 draws/s at 210–350 MIPS**; the CPU test about
  1,000 MIPS. **[measured upstream]**

**What v64's own D3D review says.** `docs/d3d-webgpu-review.md` (baseline
2026-10-29, status 2026-11-14) documents rejected pipelines, no
`pushErrorScope`/`uncapturederror`, permanently cached rejected pipelines, a
black-screen GTA San Andreas case, 4× MSAA that never resolves, `Clear`
ignoring the viewport, wrong XYZRHW semantics, and inert SM2/3 predicate
registers. It reports a 19-probe real-GPU pixel page that found bugs the Node
tests missed, and says the six-version 3DMark local acceptance is still open.
Its own feature baseline reports 133 scenarios, 114 spec-conformant, 19 known
pixel failures, zero WebGPU validation errors. **[docs]**
`v64/docs/d3d-webgpu-review.md`.

**Scanout.** Deviation **G-31** says 3D results reach the screen "by readback
into the device's picture", one readback per present, unless the
graphics-proxy compositor is used, and then only without a cursor and with a
single display. **[docs]** `v64/docs/gpu-deviations.md`.

**Verdict.** Path A has a real CPU, real Windows, real drivers and a real
D3D→WebGPU translation layer. Its Windows boot/CPU claim is credible and
measured upstream. Its D3D compatibility is **not** established by the
committed gate and its own review lists correctness gaps. It also needs a
legally obtained Windows 8.1 image, VMware Tools 13.1.5 under its EULA,
test-signing for viogpudo, and 32 GB of disk. None of that is in the
repository; this report did not reproduce it. **[claim]** **[docs]**

### 3.2 Path B — Unkernel Linux + Wine

This is the only path that runs Wine itself. There are three sub-paths, in
increasing order of performance and integration work:

**B1. Native aarch64 Wine.** Install Debian's arm64 `wine64` (Wine 10.0 in
trixie). It runs ARM64 PE programs natively. This is the cleanest integration
gate: it exercises `wineserver`, the PE loader, Unix sockets, threads,
`user32`/`winex11` or `winewayland`, and the prefix, with no CPU translation.
It does not run x86/x64 Windows software, so it is a prerequisite, not the
product.

**B2. x86-64 Wine under Box64.** Install `wine64:amd64` multiarch; Unkernel's
`kw-binfmt` already installs Box64 and registers x86_64 in `binfmt_misc`
(`unkernel/.agents/x64.md`). Every Wine process is translated, including
`wineserver`, `services.exe`, `explorer.exe` and the app. This is the easiest
way to run a real x86-64 Windows program, and the most likely to be slow.
Box64's Box32/i386 mode is weak, so 32-bit-only apps are a separate risk.

**B3. Hangover (ARM64 Wine + ARM64EC/FEX).** Wine and all Unix/Windows
syscalls run natively; only the x86-64 application is translated by FEX.
The companion report calls this "the best ARM64-native path". It requires an
ARM64EC Wine build (ARM64EC has been supported since Wine 10; its LLVM
toolchain was still experimental there), the FEX ARM64EC library, and
Hangover's packaging. It has not been built or tested here.

**Graphics in Path B.** Wine's D3D implementation is wined3d, which targets
OpenGL (or a Vulkan backend). Unkernel's guest graphics are:

- virglrenderer 1.3.0 compiled to wasm, drawing on WebGL2: **GL 2.1 / GLES
  3.0** class, with `drawFrame` by `ImageBitmap`, no per-frame readback.
  Upstream only; WebMachine does not pass `gl`/`gpu` yet. **[docs]**
  `docs/research/webgpu.md` §4.1.
- kwvk: guest Vulkan ICD over vsock, SPIR-V→WGSL via Naga, **API 1.2
  reported but a subset implemented**, presentation by readback. **[docs]**
  `docs/research/webgpu.md` §4.2.

GL 2.1 is enough for simple D3D9 fixed-function and shader-model-2 content,
not for D3D10/11 feature levels. There is no Vulkan 1.3, so DXVK/VKD3D are
out. A Wine Vulkan backend on kwvk would be limited by the same subset. The
realistic Path B graphics target is **D3D9-class, 640×480–1280×720, simple
scenes**, with frame time recorded, not modern games.

**Display, audio, storage, network.**

- Display: Wine 11 has a Wayland driver; Unkernel upstream ships `wland`, a
  wasm compositor plus guest relay that presents guest Wayland windows in the
  page (`unkernel/.agents/web.md` §"Wayland desktop"). WebMachine does not
  wire `wland` yet. The simpler test path is X11 inside the guest with Xvfb,
  or Xorg on `kwfb` (upstream documents both), then read the guest
  framebuffer. **[docs]**
- Audio: Wine XAudio2 → guest ALSA → Unkernel `/dev/dsp` → Web Audio. The
  WebMachine sink exists and is verified for `glimmer`; Wine is untested.
- Storage: Wine prefix on the guest ext4 data disk → IndexedDB overlay. This
  is real but slow and quota-bound; a Wine prefix is hundreds of MB before
  any game.
- Network: Wine `winsock` → guest Linux sockets → `kwnet` → Wisp (browser) or
  direct host sockets (Node). Wisp has no UDP, no half-close and placeholder
  DNS (`STATUS.md`), which is already too limited for Steam.

**Synchronization.** Unkernel's tree contains no `ntsync`, `futex_waitv` or
futex2 implementation (grep of the pinned tree finds only an `eventfd`
reference in the virgl bridge). Wine 11 will therefore use `wineserver`, or a
patched esync path if one is supplied. Wine's own NTSync is unavailable until
the guest kernel implements it. This is a measurable performance risk, not a
correctness blocker.

**Licensing.** Wine and Hangover are LGPL-2.1; Box64 and FEX are MIT; DXVK is
zlib; VKD3D-Proton is LGPL-2.1; Unkernel's virgl wasm module is
GPL-2.0-or-later. None of these is a blocker, but distributing a Wine image
triggers LGPL source/notice obligations, and the virgl module already has a
GPL notice in `THIRD_PARTY_NOTICES.md`.

### 3.3 Comparison

| Dimension | Path A: v64 + real Windows | Path B: Unkernel + Wine |
| --- | --- | --- |
| What runs | Real Windows kernel, drivers, Win32/Win64 apps | Windows PE apps through Wine; no Windows kernel drivers |
| API fidelity | Highest by construction (it is Windows) | Good for many apps; Wine's own gaps remain |
| D3D9 | v64 SVGA/proxy; claimed, not independently verified | wined3d → GL 2.1; plausible for simple content, unmeasured |
| D3D10/11 | v64 claims FL11_0; own review lists correctness bugs | Not viable on GL 2.1; would need GL 4.x or Vulkan |
| D3D12 / DX12 | None (v64 has no DX12 driver) | None (no Vulkan 1.3) |
| CPU performance | 180 MIPS during Windows boot; 175 s boot (upstream) | No end-to-end Wine number; Box64 2.3× compute / 25–40× startup inside Unkernel |
| GPU performance | 2,400–5,600 draws/s in 3DMark06 from a saved state (upstream) | No measurement; virgl on WebGL2, likely software-bound on this host |
| Boot/startup | 166–217 s to Windows desktop | Wine prefix creation and app startup unmeasured; process-spawn heavy |
| Image/licence | Windows 8.1 image, VMware Tools EULA, test signing; not redistributable | No Windows licence; Wine/Hangover/Box64/FEX licences are redistributable with notices |
| Maintenance | One young v86 fork plus a proprietary driver and WebGPU executor | Wine (mature) + Box64/FEX/Hangover (small teams) + our Unkernel integration |
| Kernel anti-cheat | Could load in the real Windows guest in principle; vendors commonly block VMs, and v64 is not a supported platform | Cannot load a Windows kernel driver under Wine; user-space EAC/BattlEye only with publisher enablement |
| Steam client | Windows client in principle; CEF/D3D11/network/storage unverified | Linux client is x86-64 + 32-bit glibc + CEF; Box64/box32 path, unverified |

The honest summary: **A is the better Windows-compatibility bet and the worse
licensing/verification bet; B is the better open-source and no-Windows-licence
bet and the worse graphics/performance bet.** They answer different questions
and should not be conflated in the roadmap.

---

## 4. Steam

### 4.1 What the client requires

Valve's own Linux client requirements (README, `steam-for-linux`):

- 64-bit Ubuntu or Ubuntu LTS, x86-64 kernel;
- x86-64 CPU with `CMPXCHG16B` and `SSE3`;
- 512 MB RAM, 5 GB storage, internet for installation;
- **64-bit and 32-bit (i386) glibc**;
- 64-bit and 32-bit graphics drivers;
- glibc 2.31 or newer since 2025-08-15.

**[docs]** <https://github.com/ValveSoftware/steam-for-linux>.

The UI is `steamwebhelper`, a CEF/Chromium embed. CEF brings a multi-process
model, a GPU process, shared memory, a sandbox that wants user namespaces or a
setuid helper, and a large font/dbus/X11/Wayland surface. Valve's own issue
tracker documents CEF sandbox failures on systems without user namespaces and
under Flatpak. **[docs]** <https://github.com/ValveSoftware/steam-for-linux/issues/8373>,
<https://github.com/chromiumembedded/cef>.

The Windows client adds the same CEF stack plus Windows networking, DirectX
(CEF/ANGLE), registry, services and updates. Under v64 it would need a working
D3D11 path for CEF, which is exactly the unverified part of Path A.

### 4.2 What a browser VM adds on top

| Requirement | Browser/WebMachine status |
| --- | --- |
| Native x86-64 ELF client | Must run under Box64 inside aarch64 Unkernel, or inside a real Windows guest (Path A). Valve does not list or support a native aarch64 Linux client. |
| 32-bit i386 glibc | Not present on aarch64. Box64's Box32 is documented as "highly experimental and unstable"; there is no verified i386 userland. |
| CEF sandbox | Unkernel's defconfig enables `CONFIG_USER_NS=y` (`kernel/patches/linux/0029-wasm-add-kw_defconfig.patch:79`), but CEF's `clone3`/setuid/namespace behaviour has not been tested in this kernel. |
| GPU process / D3D or GL | Unkernel has virgl GL 2.1; CEF can fall back to software, but the Steam UI and store are heavy. Path A has v64's D3D11 claim. |
| Multi-GB storage and updates | IndexedDB quota and eviction; a 5 GB client plus games is far beyond a typical quota. Snapshot size grows with RAM and disk. |
| Network | Browser uses Wisp: no UDP, no half-close, placeholder DNS; Steam login, CDN, friends, matchmaking and updates use many endpoints and long-lived connections. Direct sockets exist only in Node, not in the browser product. |
| Authentication / DRM | Login, Steam Guard, session tokens, CEG/Steam DRM wrapper. The wrapper checks that Steam is running and the account owns the app. |
| Anti-cheat | User-space EAC/BattlEye need per-title publisher enablement; kernel-space anti-cheat is explicitly unsupported by Proton and cannot load under Wine. A real Windows guest can load a kernel driver, but vendors commonly block VMs. |

### 4.3 Legal and distribution constraints

- The Steam Subscriber Agreement grants a personal, non-commercial licence to
  use "Content and Services"; the client and games are "licensed, not sold".
  It prohibits copying, publishing, distributing, reverse engineering or
  creating derivative works without Valve's written consent. **[docs]**
  <https://store.steampowered.com/subscriber_agreement/english/>.
- Therefore WebMachine must not bundle the Steam client, Steam runtime, game
  depots, or a Windows image. A user-supplied installation in a user-owned
  machine is the only defensible shape, and it still has to comply with the
  SSA and each game's EULA.
- The Steam DRM wrapper "verifies game ownership and ensures that Steamworks
  features work properly by launching Steam before launching the game"; CEG
  encrypts a per-user executable. Neither can be shipped or bypassed.
  **[docs]** <https://partner.steamgames.com/doc/features/drm>.
- Windows 8.1 and VMware Tools are proprietary and not redistributable.
  v64's BSD-2 licence covers the emulator, not the guest.
- Wine/Hangover (LGPL-2.1), Box64/FEX (MIT), DXVK (zlib), VKD3D-Proton
  (LGPL-2.1) can be redistributed with notices and, for LGPL, source/relink
  obligations. The Unkernel virgl wasm module is GPL-2.0-or-later and already
  has a notice.

### 4.4 Compatibility matrix and gates

Legend: ✅ measured here; 🟡 upstream claim/test not reproduced; ⚠️ partial or
with caveats; ❌ not viable; ❓ unknown/blocked on assets.

| Target | What it needs | Status | Gate |
| --- | --- | --- | --- |
| **DRM-free standalone Win32 app** (e.g. a console tool, `notepad`, `winver`) | Wine + a display for GUI | 🟡 plausible; no Wine-on-Unkernel test yet | W0 (ARM64 PE), W1 (x86-64 PE) |
| **DRM-free D3D9 sample/game** | Wine wined3d → GL 2.1, or v64 SVGA | ⚠️ plausible in B, unmeasured; claimed in A | W3 (B), A4 (A) |
| **D3D10/11 sample/game** | GL 4.x/Vulkan 1.3 (B) or v64 WDDM (A) | ❌ in B; 🟡 in A | A4 |
| **DX12 / Vulkan 1.3 game** | Vulkan 1.3 | ❌ no browser path | — |
| **Steam client (Linux)** | x86-64 ELF, 32-bit glibc, CEF, network, 5 GB+ | ❌/❓ no verified path; Box64 + box32 | S1 |
| **Steam client (Windows, Path A)** | Windows image, CEF/D3D11, network, storage | ❓ no image/credentials; D3D unverified | S2 |
| **Steam DRM game** | Working Steam client + auth + CEG | ❌ until S1/S2 | S3 |
| **Steam game with user-space EAC/BattlEye** | Publisher-enabled Linux module, Windows environment | ❌ not a supported platform; do not attempt bypass | S4 |
| **Kernel anti-cheat title** | Real Windows kernel + vendor allow | ❌ policy/technical; vendors block VMs | S5 |

The three questions must be kept separate:

1. **"Can WebMachine install and launch a DRM-free game?"** This is a Wine
   question. A standalone `.exe` copied into the guest, no Steam, no DRM, is
   the realistic first milestone.
2. **"Can WebMachine run the Steam client?"** This is a CEF + 32-bit libs +
   network + storage + authentication question. It is much larger and has no
   verified path.
3. **"Can WebMachine run anti-cheat titles?"** This is a policy and kernel
   question. Under Wine the answer is no for kernel anti-cheat; under a real
   Windows guest it is technically possible in principle but unsupported and
   commonly blocked. Do not promise it.

---

## 5. Phase 5: staged, testable plan

Principles, consistent with `AGENTS.md` and `ROADMAP.md`:

- Reuse Wine, Box64/FEX/Hangover and v64. Do not write a new x86 emulator or a
  new D3D translator.
- Separate the CPU/OS gate from the graphics gate. A working `cmd.exe` says
  nothing about D3D.
- Every claim gets a test image, a command and a recorded result.
- No Windows image, Steam client, game depot or driver package in the repo.
- Prefer Node integration tests for CPU/console gates (fast, no compositor)
  and Playwright for display gates.

### Stage 0 — Wine-on-Unkernel integration (1–2 weeks)

Deliverable: `tests/wine/wine-smoke.mjs`, a `pnpm test:wine` script, and a
short `tests/wine/README.md` with provenance and package versions. Boot the
Debian trixie image, install arm64 `wine64`, create a prefix, and run an ARM64
PE program.

Acceptance:

- `wine --version` prints the Debian Wine version (10.0 at the time of
  writing) and exits 0.
- `wine cmd /c "echo ARM-42"` prints `ARM-42` and exits 0.
- Prefix creation (`wineboot -u`) succeeds with no `wineserver`/socket error.
- Record: install time, prefix size, prefix creation time, median of five
  `wine cmd /c exit 0` wall times, guest `stats().jit`.
- It is allowed to fail; the failure text is the result. Do not skip the gate.

Reuse: Unkernel Debian, Debian arm64 Wine. Build: only the harness.

### Stage 1 — x86-64 Windows PE under Box64 (2–4 weeks)

Deliverable: the same harness with a second phase: `dpkg --add-architecture
amd64`, install `wine64:amd64`, run it through `binfmt_misc`/Box64, and execute
`wine64 cmd /c "echo X64-42"`. Build a tiny x86-64 PE only if a built-in
Windows program is not enough; keep the source in `tests/wine/` and compile it
in CI, not commit the binary.

Acceptance:

- `X64-42` and exit 0.
- Median startup of five runs is recorded and compared with the ARM64 phase.
- A declared product gate: if median startup is over **120 s per invocation**,
  stop and evaluate Hangover/FEX before building graphics on top.
- If it fails, preserve the exact Wine/Box64 error and the failing syscall or
  library; that is the input to the Hangover decision.

Benchmark: native ARM64 Wine vs x86-64 Wine under Box64 for the same `cmd.exe`
workload. This isolates translation overhead from Wine's own startup. Also
record guest instructions retired if `stats()` exposes them, and host wall
time. Write JSON under `bench/results/`.

Risk: Debian's multiarch install upgrades arm64 libc to match the foreign
version (`unkernel/.agents/x64.md`), and Box64's wrapped libraries may not
match Wine's expectations. Run on a disposable data disk. `wine64` is
`Multi-Arch: foreign`, so the amd64 loader may not co-install with the arm64
one; remove the arm64 `wine64` first or use a second disk, and keep the two
prefixes separate because their PE builtins differ by architecture.

### Stage 2 — Wine graphics: notepad/winver, then a D3D9 sample (3–5 weeks)

Deliverable:

- `tests/wine/wine-display.mjs` (or a Playwright spec) that starts Xvfb in the
  guest, runs `wine notepad` or `wine winver`, asserts a window titled
  "Notepad"/"About Wine" via `xwininfo -root -tree`, captures a non-blank
  frame, and kills the app.
- A committed C source for a small D3D9 sample, compiled with
  `x86_64-w64-mingw32-gcc` in CI (no binary committed), rendered at 640×480,
  with a readback hash and a frame-time measurement. Use Wine's built-in
  `d3d9.dll` (wined3d) first; do not install DXVK.
- If Unkernel's `gl: true`/virgl path is wired, run it there; otherwise the
  sample runs on the guest's software Mesa (llvmpipe) and records that fact.
  A software result is a correctness result, not a performance claim.

Acceptance:

- Window appears; screenshot/frame is not a uniform color.
- D3D9 sample clears to a known color, draws at least one triangle, and its
  readback hash matches the reference for the same renderer.
- Frame time and renderer string are recorded.
- No claim of D3D10/11 or of playable frame rates.

### Stage 3 — Hangover/FEX evaluation (3–6 weeks, conditional)

Only if Stage 1 or Stage 2 shows Box64 is the bottleneck (startup > 120 s, or
D3D frame time dominated by CPU translation).

Deliverable: an ARM64EC Wine build or Hangover package inside the Debian
image, with FEX as the emulator DLL. Run the same `cmd.exe` and D3D9 sample.

Acceptance:

- Same strings and exit codes as Stage 1.
- Startup ratio versus Box64 is measured; the hypothesis is that native Wine
  and native syscalls remove most of the 25–40× spawn cost. No number is
  promised until measured.
- License/notice audit for Hangover (LGPL-2.1) and FEX (MIT).

Risk: ARM64EC toolchain and Hangover packaging are substantial; Wine 11's
ARM64EC support is newer than Debian's Wine 10. Timebox it and keep the Box64
path as the fallback.

### Stage 4 — v64 Windows D3D gate (parallel, 3–6 weeks, decisive for Path A)

This is the existing `docs/research/x86-strategy.md` §11.6 gate, not a new
plan. Preconditions: a legally obtained Windows 8.1 x64 image with a test
account, VMware Tools 13.1.5 under its EULA, test signing for viogpudo, and a
WebGPU-capable browser (not SwiftShader for performance numbers).

Reuse v64's harness:

```sh
WIN_IMAGE=/path/to/windows8.img \
WIN_CORES=2 WIN_MEMORY_MB=2048 X64_JIT=1 \
WIN_GRAPHICS_ADAPTER=vmware_svga WIN_GPU_RENDERER=chrome \
WIN_STOP_AT_DESKTOP=1 \
node tests/x64/windows_boot.mjs
```

Then attach the 3DMark06 disk (`WIN_HDB`) and the D3D probe page. Acceptance
extends the boot/CPU gate with:

- D3D11 adapter reports FL11_0;
- 3DMark06 completes all tests, or a committed D3D11 sample renders known
  pixels;
- v64's 19-probe pixel page passes, not just "the desktop appeared";
- 20-minute soak, no host error; 1/2/4-core boot; snapshot at desktop;
- boot-to-desktop and frame/draw numbers recorded.

If it fails, keep v64 for Linux/legacy images and treat modern Windows as
research. Do not claim Windows 7/10/11 from a Windows 8.1 result.

### Stage 5 — real games, then Steam (3–6 months, gated)

Order:

1. A DRM-free standalone D3D9 game or demo, copied by the user, no Steam.
2. A second title with a different engine, to avoid overfitting.
3. Steam client only if the network, storage, CEF and legal gates pass.
4. Anti-cheat titles never as a compatibility promise; only user-space
   EAC/BattlEye if the publisher enables Linux and the environment is honest
   about being a VM.

Compatibility matrix to maintain: title, engine, API, DRM, anti-cheat, image
provenance, Wine/Proton version, renderer, resolution, measured frame time,
known visual defects. No title is "works" from a menu screenshot.

### What to build vs reuse

| Need | Reuse | Build |
| --- | --- | --- |
| Windows API | Wine 10/11 (arm64 or x86-64) | packaging and capability reporting |
| x86-64 on aarch64 | Box64, FEX, Hangover | integration and measurements, not a translator |
| D3D9 on GL | Wine wined3d, Mesa, virgl | test sample and renderer wiring |
| D3D10/11 on WebGPU | v64 GX/SVGA (Path A) | independent correctness gate, not a new translator |
| Display | Unkernel `wland`, Xvfb/Xorg on `kwfb` | selection, input mapping, screenshots |
| Audio | Unkernel ALSA/Web Audio | Wine test and format coverage |
| Storage | Unkernel ext4/IndexedDB | prefix image layer, quota handling |
| Network | Unkernel kwnet/Wisp/direct | Steam-grade networking is not solved; do not pretend |
| Tests | Node + Playwright patterns | Wine-specific gates and benchmarks |

### Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Box64 cannot run Wine's loader/`wineserver` | Path B stops at Stage 1 | Capture the exact error; try Hangover/FEX, do not write a translator |
| Wine's process startup is 25–40× slower | Unusable interactive apps | Measure; use Hangover (native Wine) if Box64 is the cause |
| GL 2.1 ceiling | D3D9 only, no D3D10/11/DX12 | State it; do not schedule DXVK/VKD3D |
| No ntsync/futex2 in Unkernel | Slow synchronization, game stutter | Add ntsync to the kernel or use esync; measure before claiming |
| Windows/VMware Tools licences | Cannot ship Path A image | User-supplied image; document provenance |
| v64 D3D correctness | Path A gate fails late | Run the 19-probe page early; keep v64 for Linux/legacy |
| Steam client is proprietary and network-heavy | No browser product | Treat as user-supplied, last; do not bundle |
| Anti-cheat policy | Bans, legal risk | Never bypass; exclude from compatibility claims |
| LGPL/GPL obligations | Distribution compliance | Notices, source offer, legal review |
| Browser storage quota | Games/prefixes evicted | Report quota; no silent durability claim |

---

## 6. Concrete next experiment for this repository

**Goal:** prove or disprove that Wine runs inside Unkernel's aarch64 Debian
guest, first natively and then as x86-64 under Box64, with measured startup
costs. This is the cheapest decisive gate before any graphics or Steam work.

**Why this one:** it needs no Windows image, no VMware Tools, no Steam account,
no GPU and no new emulator. It reuses the pinned Unkernel Debian image, Debian's
Wine package, and the Box64 path Unkernel already documents. It produces a
real number (or a real failure) in one run.

**Files:**

```text
tests/wine/wine-smoke.mjs        new: boot, install, exec, measure, JSON report
tests/wine/README.md             new: provenance, package versions, commands
package.json                     add "test:wine": "node tests/wine/wine-smoke.mjs"
bench/results/<timestamp>-wine-smoke.json   generated, committed when stable
```

No image or binary is committed. `scripts/fetch-distro.mjs debian` already
knows how to stage the Debian image; serve it with a Range-capable local server
(reuse `experiments/v64/server.mjs`, or the Vite dev server), because the SDK
expects a `distroUrl`.

**Commands:**

```sh
node scripts/fetch-distro.mjs debian
pnpm build
pnpm test:wine
```

The harness should do, in order, and stop at the first failure:

1. Boot `WebMachine` with the Debian image, `memoryMiB: 2048`,
   `network: "direct"` (Node host sockets), `display: false`.
2. `apt-get update`; `apt-get install -y --no-install-recommends wine` (the
   arch-all wrapper plus arm64 `wine64`; there is no arm64 `wine32`, so the
   dependency resolves to the 64-bit loader). Record the installed version
   and size.
3. `WINEPREFIX=/root/.wine-arm64 wineboot -u`; record wall time and prefix
   size.
4. `WINEPREFIX=/root/.wine-arm64 wine --version`.
5. `WINEPREFIX=/root/.wine-arm64 wine cmd /c "echo ARM-42"`; assert `ARM-42`
   and exit 0; measure five runs.
6. `dpkg --add-architecture amd64`; `apt-get update`; `apt-get install -y
   --no-install-recommends wine64:amd64`. `wine64` is `Multi-Arch: foreign`,
   so this may replace the arm64 loader; that is fine because Phase A is
   already measured, and the arm64 prefix stays on disk. Confirm `box64` is
   present (the `kw-binfmt` path installs it on first x86-64 execution).
7. Resolve the x86-64 loader's path with `dpkg -L wine64:amd64` (Debian
   installs it as `/usr/lib/wine/wine64`); `WINEPREFIX=/root/.wine-x64
   <that path> --version`.
8. `WINEPREFIX=/root/.wine-x64 <that path> cmd /c "echo X64-42"`; assert
   `X64-42` and exit 0; measure five runs.
9. Write JSON: versions, install times, prefix sizes, median/p95 startup for
   both phases, ratio, `stats().jit`, and any failure text.

**Expected measurable result:**

- Phase A: `wine-10.0` (Debian trixie at the time of writing) and `ARM-42`.
  Prefix creation and startup times are recorded; there is no prior baseline,
  so the numbers are the result, not a pass/fail threshold.
- Phase B: either `X64-42` with a startup ratio, or a specific failure from
  Box64/Wine. Both are useful. The only hard gate is: if median `X64-42`
  startup exceeds **120 s**, stop and evaluate Hangover/FEX before building
  graphics.

**What it proves:** Wine's Unix side (`wineserver`, PE loader, prefix,
sockets, threads) works on Unkernel; Box64 can execute Wine's x86-64 loader and
a real x86-64 Windows PE. **What it does not prove:** D3D, audio, input,
persistence, performance for games, Steam, or anti-cheat.

**If Phase A fails:** the blocker is Wine/Unkernel integration, not x86
translation. Capture the `wineserver`/socket/PE error and fix that first.
**If Phase B fails:** capture the exact Box64/Wine error and try Hangover/FEX
next, not a new emulator. **If both pass:** proceed to Stage 2 (notepad/winver,
then the D3D9 sample).

**Estimated cost:** one Debian image (already supported by
`scripts/fetch-distro.mjs`), a few hundred MB of guest packages, and one
long-running Node test. This is a measurement, not a product feature.

**Result (measured 2026-11-28, `feat/wine-gate`):** both phases passed in
`experiments/wine/run.mjs` on Debian 13 aarch64 with a 4 GiB data disk.
Native `wine` 10.0~repack-6 printed `ARM-42` 5/5, median 506 ms, after a
27.2 s / 543 MiB prefix. `wine64:amd64` 10.0 under `box64` 0.3.4 printed
`X64-42` 5/5, first 6.7 s then median 42.3 s (83.7× native), after a 154.5 s
/ 772 MiB prefix. Packages survived a reboot on the data disk and `X64-42`
still ran in 39.0 s. Both prefixes warn that the 32-bit `rundll32.exe` is
missing (no arm64 `wine32`). Median 42.3 s is below the 120 s stop
threshold, but the FEX/Hangover comparison is now the right next gate before
graphics. Evidence:
`experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json`; method and
limits in `experiments/wine/README.md`.

---

## Key facts

- Wine is an API reimplementation, not an emulator; Proton is Wine + DXVK +
  VKD3D-Proton + media + sync patches + a Steam runtime. Both are native Linux
  userspace and cannot execute in a browser page.
- Old WoW64 runs 32-bit apps in a 32-bit Unix process and needs 32-bit libs;
  new WoW64 thunks 32-bit PE to 64-bit Unix. Wine 9.0 made it experimental,
  Wine 11.0 made it fully supported and removed the `wine64` loader.
- Wine 10.0 added full ARM64EC support and the 64-bit x86 emulation interface;
  FEX implements it. Hangover uses native ARM64 Wine and emulates only the
  application, breaking out at Windows/Wine syscalls.
- Box64's `docs/WINE.md` documents x86-64 Wine under Box64, x86-64 Wine WOW64,
  and experimental Box32. Box64's ARM64EC support was still planned at the
  pinned commit, so 64-bit Hangover uses FEX, not Box64.
- Inside Unkernel, Box64 measured 2.3× native on CoreMark, 2.4× on zstd, 6.7×
  on Python startup, 25× on Node startup and 40× on dash process spawning
  (upstream, i7-10700K). Wine is process-spawn heavy, so startup is the first
  risk; no Wine-specific number exists yet.
- Proton 11.0 is based on Wine 11.0 and ships DXVK 2.7.x, VKD3D-Proton
  3.0-alpha, vkd3d 2.1, dxvk-nvapi 0.9.2, Wine Mono 11.x, Xalia 0.5, and FEX
  for ARM64EC builds. NTSync is the default synchronization path where the
  kernel supports it.
- VKD3D-Proton requires Vulkan 1.3, 1,000,000 `UpdateAfterBind` descriptors,
  `samplerMirrorClampToEdge`, `shaderDrawParameters`, `VK_EXT_robustness2` and
  `VK_KHR_push_descriptor`; DXVK needs a modern Vulkan driver too. Browsers
  expose WebGPU, not Vulkan.
- Unkernel's guest graphics are virgl on WebGL2 (GL 2.1 / GLES 3.0 class) and
  a Vulkan 1.2-reporting subset (`kwvk`), presentation by readback. WebMachine
  does not wire either yet. v64's Venus reaches Vulkan 1.1. None is enough for
  DXVK/VKD3D.
- v64's Windows 8.1 path is a real Windows kernel with VMware SVGA/virtio-gpu
  and a WDDM driver, not Wine. Its committed gate asserts boot/desktop and
  native/WOW64 CPU probes; D3D is an optional, operator-driven 3DMark harness.
  Its own D3D review lists rejected pipelines, unresolved MSAA, a GTA SA black
  screen, and an open six-version 3DMark acceptance.
- v64's own measurements: 166–217 s first boot to the Windows desktop (median
  175 s on a loaded 10-core Mac), about 180 MIPS during boot, and 2,400–5,600
  draws/s in 3DMark06 from a saved state. These are upstream measurements, not
  reproduced here.
- Steam's Linux client requires x86-64, 32-bit i386 glibc, 64/32-bit graphics
  drivers, 5 GB storage, network and glibc 2.31+. Its UI is CEF/Chromium,
  which brings a GPU process, shared memory and a sandbox that wants user
  namespaces or a setuid helper.
- Steam's SSA licenses the client and games for personal, non-commercial use
  and prohibits redistribution; the DRM wrapper checks that Steam is running
  and the account owns the app. WebMachine must not bundle Steam, games or
  Windows images.
- Steamworks says Proton supports user-space Easy Anti-Cheat and BattlEye only
  when each publisher enables it; kernel-space anti-cheat is not supported by
  Proton and cannot load under Wine. A real Windows guest could load a kernel
  driver in principle, but anti-cheat vendors commonly block VMs and this is
  not a supported platform.

## Recommended next experiment

The Wine smoke gate described in §6 is measured (both phases passed; see the
result note there). The FEX/Hangover comparison was attempted next and is
**blocked before the measurement** (2026-11-28): Debian 13 aarch64 packages
neither FEX nor Hangover; the pinned Hangover 11.16 `debian13_trixie_arm64`
release installs and its loader reports `wine-11.16 (Hangover)`, but
`wineboot -u` page-faults with the 4 GiB data disk at 100% full, so the
`ARM-42`/`X64-42` fixtures never run. The recorded error and disk state are in
`experiments/fex/README.md` and its JSON evidence; `pnpm test:fex --disk 8`
is the next, uncompleted attempt, not a result. If an 8–12 GiB disk lets
Hangover create a prefix, run the same five-sample gate and keep the faster
path before writing graphics code. If it does not, accept the measured Box64
cost and proceed to the first graphics gate (guest GL, then a byte-checked
wined3d D3D9 sample), not to D3D11/DXVK. This is still a measurement, not a
product feature, and needs no Windows image, GPU, Steam account or new
emulator.

## What is currently blocked

- **No native ELF execution in a browser.** Wine, Proton and the Steam client
  must run inside a guest OS; they cannot be imported by the page.
- **No Vulkan 1.3 in the browser.** DXVK, VKD3D-Proton and DX12 games are
  blocked until a Vulkan 1.3-class driver exists; WebGPU is not a substitute.
- **No hardware WebGPU on this host.** `/dev/dri/card0` is `bochs-drm`;
  Chromium exposes SwiftShader only with `--enable-unsafe-webgpu`. All GPU
  numbers here are software or upstream claims. See `docs/research/webgpu.md`.
- **No Windows 8.1 image, VMware Tools package or Windows licence in the
  repository.** v64's Windows boot and D3D claims cannot be independently
  reproduced without user-supplied assets.
- **No Steam account or credentials, and no redistributable Steam client.**
  The Steam client and games cannot be bundled; a user-supplied install is the
  only path, and it is not implemented.
- **No verified 32-bit i386 userland on aarch64.** Box64 Box32 is experimental;
  the Steam Linux client and old 32-bit games are not covered.
- **No ntsync/futex2 in Unkernel's tree.** Wine 11 will fall back to
  `wineserver`; synchronization performance is unmeasured.
- **No ARM64EC Wine/Hangover build integrated.** FEX and Hangover are not in
  the image; the best ARM64-native path is a build task, not a runtime toggle.
- **No arbitrary TCP/UDP in the browser.** Wisp has no UDP, no half-close and
  placeholder DNS; Steam login, CDN, updates and anti-cheat endpoints are not
  a supported workload.
- **No kernel-mode anti-cheat path under Wine.** User-space EAC/BattlEye need
  publisher enablement; bypassing anti-cheat is out of scope and a ban/legal
  risk.
- **No storage budget for Steam.** A 5 GB client plus games exceeds typical
  browser quota; IndexedDB eviction would break updates and installs.


---

## Post-report measurement (2026-11-28): Hangover/ARM64EC works

The recommended experiment was run, then repeated with an 8 GiB data disk.
Hangover 11.16 (native aarch64 Wine + ARM64EC/FEX) installs on the Unkernel
Debian 13 guest and completes `wineboot -u`; the 4 GiB disk used by the Box64
gate is too small for the install plus prefix.

Measured five runs each: native `ARM-42` median **36 ms**; x86-64 `X64-42`
under `libarm64ecfex.dll` median **66 ms** (1.8× native). Box64's median was
**42.3 s**, so ARM64EC/FEX is ~641× faster for process startup. Install is
338 s, prefix 95 s, disk 2.7 GiB used. This is a 3 KiB console PE, not a GUI,
D3D, 32-bit or real-application result. See ADR-0005 and
`experiments/fex/results/2026-11-28T15-00-06Z-fex-hangover.json`.

### 32-bit follow-up (2026-11-28): i386 runs via Box64, not FEX

A 3 KiB i386 PE (`PE machine 0x014c`, prints `X86-32`) was added and measured
on the same Hangover install. Stock Hangover 11.16 runs it 5/5 through
`wowbox64.dll` at a **634 ms** median (16.7× native `ARM-42`; exit 0), with
`X86-32` correct. Writing `libwow64fex.dll` to
`HKLM\Software\Microsoft\Wow64\x86` does not change the loaded DLL:
`wow64.dll` contains the literal name `wowbox64.dll`. Forcing the shipped FEX
DLL under that name prints `starting FEX (Hangover 11.16) based
libwow64fex.dll` and then raises `c0000005` (exit 5). The 32-bit FEX path is
therefore unproven/blocked in 11.16; the Box64 WoW64 path is the working one.
Evidence: `experiments/wine32/results/2026-11-28T15-23-43Z-wine32.json` and
`...15-25-33Z-fex-swap.json`, method in `experiments/wine32/README.md`.

The next gate is a byte-checked wined3d D3D9 sample through Unkernel guest
virgl/WebGL2, then D3D11/DXVK only after a Vulkan 1.3-class surface exists.
