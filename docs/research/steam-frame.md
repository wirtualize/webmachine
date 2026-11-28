# Steam Frame: Windows x86 games on ARM64, and the WebMachine delta

Research date: **2026-11-28**. No headset was inspected and no benchmarks were
run for this report. **Verified** means supported by public documentation or
source code; **Reported** means an attributed interview, device report or
performance assertion; **Unclear** means the evidence does not establish it.
Source availability is not proof that a particular binary ships on every device.

## 1. Hardware, OS and version evidence

- **Verified:** Steam Frame uses the **Qualcomm Snapdragon 8 Gen 3**, a **64-bit
  ARM/AArch64** SoC, not an x86 CPU or a Snapdragon XR-series chip. Valve's
  specifications explicitly say “Architecture: ARM64”; Steamworks identifies
  the chip and **Arch-based Linux SteamOS**. Igalia identifies the GPU as
  **Adreno 750**. [1–3]
- **Verified:** This is an ARM Linux system with native system services and
  compatibility components, not Windows on ARM or an Android host OS.
  Steamworks documents SSH, pacman, a normally read-only system filesystem,
  remote desktop and Mesa packages. Android applications use the separate
  **Lepton** compatibility/container path. [2,4]
- **Verified:** Valve announced **SteamOS 0.5.11 Beta for Steam Frame on
  2026-11-25**, explicitly a beta-channel candidate for full release. This
  establishes a Frame-specific release, not the stable version on all units;
  substituting a Steam Deck SteamOS version would be wrong. [5]
- **Reported:** SteamOS issue #2882, opened **2026-10-04**, supplies a concrete
  device snapshot: SteamOS **0.3.0**, `VARIANT_ID=vr`,
  `BUILD_ID=20260922.6101926`, branch `rel`, kernel
  **`6.18.0-gfbdbca41fd45`**, and a
  `steam_client_linux_arm64_beta_…` client package. Its crash trace identifies
  the **drm/msm** GPU driver and its renderer is `Turnip Adreno (TM) 750`.
  These are user-supplied observations, not a current fleet manifest. [6]
- **Unclear:** The exact kernel, userspace package inventory, page-size
  configuration and downstream patches for the latest stable/beta image were
  not established. The beta announcement does not identify its kernel.
  Neither a newer kernel source branch nor mainline device support proves
  which kernel a headset boots. [5,6]

## 2. Execution stack

**Verified:** Valve explicitly documents **Windows via Proton**, **32-bit and
64-bit x86 via FEX**, and Vulkan as Frame's native graphics API. Native ARM64
Linux applications bypass the x86 translator; an x86 Linux application needs
FEX but not Wine merely because it is x86. [2,7]

The public ARM Proton implementation has this shape; this is an architecture
diagram, not an assertion about one device's installed release:

```text
 Windows x86-64 game + x86-64 DLLs       Windows i386 game + i386 DLLs
                 |                                  |
     FEX libarm64ecfex.dll JIT            FEX libwow64fex.dll JIT
       + ARM64EC call dispatch              + Wine WoW64 boundary
                 |                                  |
       ARM64EC Wine / graphics DLLs       64-bit ARM Wine services
                 |                         (some DLL code stays x86)
                 +------------------+---------------+
                                    |
                      ARM64 Linux / Wine Unix side
                                    |
             D3D -> DXVK / vkd3d-proton -> Vulkan
                                    |
                    Mesa Turnip -> Linux GPU driver
                                    |
                            Adreno 750 hardware
```

### FEX, Wine, Proton and 32-bit games

- **Verified:** FEX is a user-mode dynamic translator: its JIT emits ARM64
  machine code for x86/x86-64 instructions. Its Linux frontend can forward
  OpenGL/Vulkan calls to host libraries and normally uses an x86-64 Linux
  root filesystem for ELF dependencies. This is distinct from embedding FEX
  as Wine emulator DLLs; the latter does not inherently require translating
  an entire x86 Wine installation or adding a full x86 Linux rootfs. [7,8]
- **Verified:** The inspected public `proton_11.0` snapshot,
  **`e78e12322b45bb31e95420a98d41e9aa13c2c07f`** (commit dated **2026-11-20**),
  builds AArch64 Unix Wine, AArch64/ARM64EC Windows components, ARM64EC DXVK
  and vkd3d-proton, and both FEX DLL variants. Its Wine submodule's `VERSION`
  says **11.0**. The build also packages FEX's Unix helper libraries. [8–10]
- **Verified:** That Wine source defaults to **`libarm64ecfex.dll` for AMD64
  emulation** and **`libwow64fex.dll` for i386 on ARM64**. WoW64 supplies the
  32-bit Windows environment and transitions to 64-bit services; **FEX still
  translates the i386 CPU instructions**. WoW64 by itself is not an x86 CPU
  emulator. No Box64 dependency is needed by this documented Proton path.
  i386 graphics DLLs can themselves remain translated; “all Proton code is
  native” is too broad a description of every module in every path. [8,10]
- **Verified:** Valve's **Proton 11.0-3 release, 2026-11-24**, explicitly updates
  FEX to **2610** and DXVK/vkd3d-proton to their **Proton 11 support branches**.
  The inspected snapshot pins FEX commit
  `14c92681f4d62cf84d901460e0358de09c8847a7`, whose commit identifies the
  FEX-2610 release. These are reproducible public versions to investigate,
  not evidence that all Frame games use that release. [8,11]
- **Unclear:** An exact universal headset Proton default, historical launch
  branch or per-title component manifest cannot be inferred from those
  repositories. Stable, Experimental and bleeding-edge development are
  different tracks. FEX's **2026-07-02** notes even identify fixes for 32-bit
  games requiring bleeding-edge Proton/Wine. Version and title matter. [12]

### Steam Runtime and graphics

- **Verified:** Steam Runtime provides a predictable **userspace library and
  container environment**, not the CPU translator or a separate VM kernel.
  Valve's current runtime documentation maps **Proton 11+ to Steam Runtime
  4**, **Proton 8–10 to sniper (3)**, and **Proton 5.13–7 to soldier (2)**.
  “Frame uses sniper/soldier” without a Proton version and architecture is
  therefore insufficient. The host can be Arch-based while a game uses
  Steam Runtime libraries. [13]
- **Verified:** DXVK implements D3D8/9/10/11 over Vulkan; vkd3d-proton implements
  D3D12 over Vulkan. Wine implements Windows APIs and the connection to Linux;
  Proton packages these projects plus Steam integration and gaming patches.
  ARM64EC builds can keep much of the graphics translation on the ARM CPU,
  avoiding x86 instruction emulation for that code. [8,14,15]
- **Verified:** Igalia's **2025-11-21** and **2026-11-03** accounts explicitly
  identify **Mesa Turnip** as Frame's Vulkan driver, replacing Qualcomm's
  proprietary Vulkan driver, with work on Adreno 7xx support, shader
  compilation, correctness and game-specific fixes. The 2025 account names
  **Zink** for OpenGL games: OpenGL can therefore run over Vulkan, rather
  than implying Frame uses Freedreno's separate GL driver. “Freedreno” also
  names the broader open driver effort; Turnip is the relevant Vulkan
  implementation. [3,16]

## 3. What “native” actually means

**Reported:** In the **2025-12-02 Verge interview**, Valve's Pierre-Loup
Griffais describes an Arm-aware Proton with most of its code compiled for Arm,
which sends x86 code into FEX and returns to Arm-native implementations at API
boundaries. Igalia later describes games running “almost as well as native ARM
games.” These are attributed architectural/performance claims, not a benchmark
of equivalent native and translated game builds. [16,17]

**Verified:** Three meanings must be kept separate:

| Meaning | What executes |
| --- | --- |
| Standalone/on-device play, sometimes called “native” in coverage | Game runs on the headset rather than a streaming PC; x86 code can still be JIT-translated. |
| ARM-native OS, libraries and drivers | ARM64 or ARM64EC instructions execute directly on Frame's ARM CPU. |
| A native ARM64 game build | The developer supplied ARM machine code; no x86 JIT is required for that code. |

**Verified:** **ARM64EC is an ABI, not an instruction translator.** It permits
ARM code to interoperate with emulated x64 code in one process using compatible
calling/data conventions. It differs from the ordinary ARM64 ABI. Wine/FEX
implement the relevant dispatch and transition machinery on Linux; this does
not mean Frame runs Microsoft's Windows kernel or Prism emulator. API thunks
bridge calling conventions, callbacks and, for WoW64, 32/64-bit data layouts.
FEX's Linux host-library thunks and Wine's PE/Unix transitions are related
optimization boundaries, not interchangeable mechanisms. [7–10,18]

**Verified, qualitative:** Costs remain in JIT compilation/cache misses and
invalidation, translating flags/SIMD and x87 operations, emulating x86 memory
ordering and unaligned atomic behavior, cross-ABI transitions, Wine services
and synchronization, and graphics/shader translation. FEX documents the memory
model and fault costs; Igalia describes software support for x87's 80-bit
precision, for which ARM has no direct equivalent. Native API code avoids
*x86 CPU translation* there; it does not remove all API or driver overhead.
GPU capacity, bandwidth and VR compositor deadlines also limit performance.
No universal overhead percentage follows from this architecture. [7,16,19]

**Unclear:** A secret Valve-only FEX fork, hardware x86 execution, guaranteed
near-native performance or universal Steam-library compatibility is not
established. Public Proton already exposes FEX integration and tuning.
Igalia's broad performance wording and FEX's documented expensive cases should
not be collapsed into a single numerical performance claim. [8,16,19]

## 4. Delta from ADR-0005 and the measured WebMachine setup

**Verified, repository evidence:** ADR-0005 uses **Hangover 11.16**, whose
release notes pin **FEX 2608** and **Box64 0.4.4**. It already has native
AArch64 Wine plus ARM64EC/FEX for x86-64: Valve did not invent a missing
ARM64EC layer that Hangover lacks. Hangover also exposes FEX WoW64 and Box64
WoW64 DLLs. [20,21]

**Verified, repository evidence:** Our x86-64 console fixture reports **66 ms**
median under Hangover/FEX versus **42.3 s** for the older whole-x86-Wine Box64
route. This compares different Wine routes/versions on a tiny startup fixture,
not game throughput or an isolated emulator speed comparison. Our i386 FEX DLL
loads then crashes `c0000005`; i386 succeeds through **`wowbox64.dll`**. The
later repository status also records real 32-bit PuTTY/7-Zip success, x86-64
PuTTY failure, and byte-checked D3D9 via wined3d/virgl. ADR-0005's original
“unproven graphics/apps” wording predates those later results. [21,22]

| Area | Valve / public Frame stack | WebMachine consequence |
| --- | --- | --- |
| CPU execution — **Verified** | FEX emits ARM64 that runs directly on hardware. | Unkernel executes AArch64 through kwemu into WASM. The existing route is **x86 → ARM64 → WASM**, including FEX's generated code; “native Wine” means native to the guest, not directly to the browser CPU. [21–23] |
| Integration — **Verified** | Public Proton combines matched Wine/FEX, both emulator DLLs, Unix helpers, ARM64EC graphics and Steam integration. | We tested a particular Hangover bundle; a new FEX DLL alone is not equivalent to replacing the full matched stack. [8,10,12,20] |
| 32-bit support — **Verified / Unclear** | Public Wine selects FEX WoW64; Valve advertises 32-bit support. | Hangover has the integration too, but our tested FEX path fails. Whether a newer matched build fixes this under kwemu remains untested. [2,10,21] |
| Graphics — **Verified** | Hardware Vulkan through Turnip, substantial driver work and per-game correctness fixes. | Current browser proof is wined3d → guest GL/virgl → WebGL2. WebGPU framebuffer presentation is not a guest Vulkan ICD. [3,16,22,23] |
| Profiles/caches — **Verified** | Public Proton enables FEX disk caching on ARM64 and generates per-game configuration; source contains precision overrides and Steam-controlled memory-ordering settings. | Portable packaging/tuning ideas, subject to correctness and cold/warm measurements. They are not proprietary prerequisites. [8,24] |
| Kernel/platform — **Reported / Unclear** | Device logs show a real ARM Linux kernel; FEX upstream describes kernel-assisted features, including a CPU-index register proposal/downstream detection patch. | Guest syscall/signal behavior can be implemented or fixed, but browser code cannot install host kernel patches or dictate the host scheduler. Exact Frame deployment of a given FEX kernel optimization is unverified. [6,23,25] |

## 5. Recommended next evaluations

1. **Recommendation grounded in Verified sources:** Evaluate a **matched public
   Proton ARM64 Wine/FEX build**, starting from the inspected Proton 11.0-3
   sources, alongside Hangover 11.16. Package both emulator DLLs and their
   matching Unix helpers; verify the compiler/ABI and loader logs. Re-run the
   existing i386 console, x86-64 PuTTY and installer regressions before games.
   Keep Box64 WoW64 as the working control. Do not assume a DLL swap fixes
   the FEX crash. [8–12,20–22]
2. **Recommendation:** Preserve the ARM64EC boundary. Use native ARM64 Linux
   controls to separate Wine, FEX and kwemu costs; measure cold/warm startup,
   steady CPU workloads, threading, input and multiple rendered frames.
   Evaluate ARM64EC graphics DLLs only when their target graphics API is
   available. A DXVK installation does not create Vulkan support. [8,14,15,23]
3. **Recommendation:** Stage a checksummed, redistributable guest image with
   matched libraries and an initialized prefix, then measure install, download,
   prefix and reboot costs separately. Evaluate Steam Runtime 4 packaging
   for ARM Proton and sniper/soldier only for the versions that require them;
   test guest namespace/container support rather than assuming it. A PE-only
   test needs no full x86 ELF rootfs merely because FEX is present. Respect
   component licenses and keep credentials/user data out of image templates.
   [7,8,13,21]
4. **Recommendation:** Try FEX disk caching and per-title settings with explicit
   correctness checks, cache invalidation and storage accounting. Upstream
   **2026-09-07** notes warn about stale/unbounded caches. Do not copy relaxed
   memory-ordering or reduced-x87-precision settings globally because they
   improve a benchmark. [19,24]
5. **Recommendation:** Continue the measured wined3d/virgl route while treating
   DXVK/vkd3d-proton as a separate GPU project. Inventory Vulkan features
   required by the chosen versions: vkd3d-proton explicitly needs Vulkan 1.3
   plus substantial descriptor/extension support. WebGPU is not a drop-in
   Vulkan API. A future bridge needs real shaders, resources, synchronization
   and presentation tests, not just a Vulkan version string. [14,15,23]

**Verified boundary:** An ordinary browser cannot execute FEX-generated native
machine code directly, load host Wine/Mesa shared libraries, expose an arbitrary
Vulkan driver or install host kernel modules. Shipping Proton files cannot
remove these restrictions. [23]

**Unclear / future work:** Reimplementing selected graphics operations over
WebGPU or emitting WASM directly from an x86 translator is possible engineering
work, not functionality obtained by compiling the existing ARM64 JIT unchanged.
The present guest route demonstrates that some Wine/FEX code can run despite
the extra translation layer; it establishes neither modern D3D compatibility
nor viable game performance. [21–23]

**Defensible claims:** Today: the named fixtures/applications and exact pixel
checks in our recorded environment. Eventually, after measurements: named
Windows x86/x86-64 games running locally in a browser, with versions, settings,
frame times, graphics path and limitations stated. **Unclear and unsupported:**
“Steam Frame compatibility,” “native browser Windows games,” universal Proton
support, near-native speed, or working kernel anti-cheat based solely on this
architecture. [21–23]

## References

All URLs accessed **2026-11-28**. Undated documentation is identified as such;
release dates are not inferred from access dates.

1. Valve, [Steam Frame product/specifications](https://store.steampowered.com/hardware/steamframe?l=english), undated live page; specifications include Snapdragon 8 Gen 3 / ARM64.
2. Valve, [What games can run standalone on Steam Frame](https://partner.steamgames.com/doc/steamhardware/steamframe/compatibility), undated Steamworks documentation.
3. Igalia, [Helping Valve to Power Up Steam Devices](https://www.igalia.com/2025/11/helpingvalve.html), **2025-11-21**; first-hand development account, including Adreno 750, Turnip, Zink and testing work.
4. Valve, [Steam Frame Debugging](https://partner.steamgames.com/doc/steamhardware/steamframe/debugging) and [Steam Frame overview](https://partner.steamgames.com/doc/steamhardware/steamframe), undated Steamworks documentation.
5. Valve, [SteamOS 0.5.11 Beta for Steam Frame](https://steamcommunity.com/app/4165890/announcements/detail/527161296156696117), **2026-11-25**.
6. User report, [ValveSoftware/SteamOS #2882](https://github.com/ValveSoftware/SteamOS/issues/2882), opened **2026-10-04**; reported device/kernel/package versions and drm/msm trace.
7. FEX maintainers, [FEX README](https://github.com/FEX-Emu/FEX/blob/main/Readme.md), undated live source documentation; Linux frontend, rootfs, host-library forwarding and configuration.
8. Valve, [Proton build](https://github.com/ValveSoftware/Proton/blob/e78e12322b45bb31e95420a98d41e9aa13c2c07f/Makefile.in), [README](https://github.com/ValveSoftware/Proton/blob/e78e12322b45bb31e95420a98d41e9aa13c2c07f/README.md), [launcher](https://github.com/ValveSoftware/Proton/blob/e78e12322b45bb31e95420a98d41e9aa13c2c07f/proton) and [submodule pins](https://github.com/ValveSoftware/Proton/tree/e78e12322b45bb31e95420a98d41e9aa13c2c07f), snapshot commit **2026-11-20**.
9. Valve Wine, [VERSION](https://github.com/ValveSoftware/wine/blob/957ac7cfa4f533fe995b3cccdddf9646b25f16f0/VERSION), submodule pinned by [8], inspected **2026-11-28**.
10. Valve Wine, [AMD64 emulator loading](https://github.com/ValveSoftware/wine/blob/957ac7cfa4f533fe995b3cccdddf9646b25f16f0/dlls/ntdll/loader.c) and [WoW64 CPU DLL selection](https://github.com/ValveSoftware/wine/blob/957ac7cfa4f533fe995b3cccdddf9646b25f16f0/dlls/wow64/syscall.c); FEX [Windows build](https://github.com/FEX-Emu/FEX/tree/14c92681f4d62cf84d901460e0358de09c8847a7/Source/Windows), pinned by [8], inspected **2026-11-28**.
11. Valve, [Proton 11.0-3 release](https://github.com/ValveSoftware/Proton/releases/tag/proton-11.0-3), **2026-11-24**; FEX [2610 commit](https://github.com/FEX-Emu/FEX/commit/14c92681f4d62cf84d901460e0358de09c8847a7), **2026-10-07**.
12. FEX maintainers, [FEX 2607 notes](https://github.com/FEX-Emu/fex-emu.com/blob/main/_posts/2026-07-02-FEX-2607.md), **2026-07-02**; Wine Unix helpers and 32-bit Proton fixes.
13. Valve, [Steam Runtime README](https://github.com/ValveSoftware/steam-runtime/blob/8cb6d88c6c4467e76a1176d4815f6dac0eb9cd24/README.md), snapshot commit **2026-09-28**; runtime/Proton mapping.
14. DXVK maintainers, [DXVK README](https://github.com/doitsujin/dxvk/blob/master/README.md), undated live documentation; API coverage and pipeline compilation.
15. vkd3d-proton maintainers, [README](https://github.com/HansKristian-Work/vkd3d-proton/blob/master/README.md), undated live documentation; D3D12 and Vulkan feature requirements.
16. Igalia, [A Year Inside the Steam Frame’s Graphics Stack](https://www.igalia.com/2026/11/steamframe.html), **2026-11-03**; first-hand Turnip/FEX work, with attributed performance assertions.
17. Sean Hollister / The Verge, [Valve interview about Arm gaming and SteamOS](https://www.theverge.com/report/820656/valve-interview-arm-gaming-steamos-pierre-loup-griffais), **2025-12-02**; Griffais interview, historical architectural explanation.
18. Microsoft, [Arm64EC](https://learn.microsoft.com/en-us/windows/arm/arm64ec), updated **2026-03-25**; ABI/interoperability definition, not evidence of Windows running on Frame.
19. FEX maintainers, [2604 notes](https://github.com/FEX-Emu/fex-emu.com/blob/main/_posts/2026-04-09-FEX-2604.md), **2026-04-09**, and [2609 notes](https://github.com/FEX-Emu/fex-emu.com/blob/main/_posts/2026-09-07-FEX-2609.md), **2026-09-07**; memory-model costs and cache limitations.
20. Hangover, [11.16 release](https://github.com/AndreRH/hangover/releases/tag/hangover-11.16), **2026-08-30**, and [versioned README](https://github.com/AndreRH/hangover/blob/hangover-11.16/README.md); emulator versions, ABI boundaries and DLL choices.
21. WebMachine, [ADR-0005](../decisions/0005-hangover-fex.md), [FEX measurements](../../experiments/fex/README.md), [32-bit measurements](../../experiments/wine32/README.md), **2026-11-28**; local project evidence, not Frame benchmarks.
22. WebMachine, [STATUS](../../STATUS.md), [D3D9 evidence](../d3d9.md), [browser virgl gate](../../experiments/d3d9-virgl/README.md), **2026-11-28**; later results supersede some ADR caveats.
23. WebMachine, [ARCHITECTURE](../../ARCHITECTURE.md), **2026-11-28**; Unkernel/kwemu/WASM execution, graphics implementation and browser constraints.
24. Valve, [FEX defaults](https://github.com/ValveSoftware/Proton/blob/e78e12322b45bb31e95420a98d41e9aa13c2c07f/FEX_Config.json) and per-app generation in [launcher](https://github.com/ValveSoftware/Proton/blob/e78e12322b45bb31e95420a98d41e9aa13c2c07f/proton), snapshot **2026-11-20**.
25. FEX maintainers, [2611 notes](https://github.com/FEX-Emu/fex-emu.com/blob/main/_posts/2026-11-05-FEX-2611.md), **2026-11-05**; CPU-index register kernel proposal and downstream detection support, not a Frame deployment manifest.
