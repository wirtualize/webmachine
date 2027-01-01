# STATUS — 2026-12-31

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
| Android kernel surface in the wasm kernel | `docs/research/android-wasm-kernel.md`; `scripts/build-android-kernel.sh` builds Linux 7.3.4 + arch/wasm with `scripts/android/kw_android.config` and boots `scripts/android/android-probe.c`: binderfs mount + `BINDER_VERSION` 8 + 128 KiB mmap + `BINDER_WRITE_READ` + `BINDER_CTL_ADD`, `selinuxfs` `enforce=0`, `DM_LIST_VERSIONS` verity 1.13.0, ext4/overlay mounts, 0.36–0.38 s boot; kernel-only, no Android userspace |
| Alpine 3.24 distro boots; `id -u` = 1000 | Playwright “boots a distribution and runs its userspace” |
| Android aarch64 bionic userspace binaries run (experimental) | Optional gate `pnpm test:android-userspace`: `Linux 7.3.4+`, Termux `bash` → `ANDROID-42`/exit 7, `coreutils` 9.12, `dpkg`, AOSP `toybox` → `TOYBOX-42`, AOSP `mksh` → `MKSH-44`; 2.1–2.8 s; no Android OS (no property service, binder, zygote/ART, APK or GUI) |
| Interactive terminal (xterm, input, resize) | Playwright “accepts interactive terminal input” |
| Programmatic `exec`, console replay, stats | Node + browser tests |
| Persistent disk across full reload | Playwright “persists guest files across a page reload” |
| Framebuffer + evdev input, real 60 fps guest game | Playwright “runs a graphical guest program on the framebuffer” |
| WebGPU framebuffer presentation (`?webgpu=1`) | Playwright “presents the guest framebuffer and matches the 2D reference byte for byte” (`maxChannelDiff` 0, offscreen readback) |
| Rectangle damage on both display paths; 720p/1080p byte-exact (measured 2026-12-04) | The 2D fallback now uses the same `FrameDamageTracker` over `frameView()` and converts/writes only the damage rectangle (`apps/web/src/present-2d.ts`); WebGPU keeps damage-aware `writeTexture`. `pnpm bench:display` at 640×480, 1280×720 and 1920×1080 is byte-exact (`maxChannelDiff` 0, WebGPU source diff 0): the 2D damage path writes **0.4–1.6% of pixels** and is **1.7–2.4× faster** than its forced-full path (1080p 13.1 vs 23.9 ms); WebGPU damage writes the same pixels but is scan-bound under SwiftShader (1080p 18.3 ms vs 2.3 ms queued full write). Playwright “2D damage writes only the changed rectangle…” and “presents 1280x720 and 1920x1080 byte-exactly…” pass (9/9 WebGPU suite); `bench/results/2026-12-04T07-58-18Z-display-webgpu.json` |
| Guest OpenGL on virglrenderer/WebGL2 (`gl: true`, `?gl=1`) | Optional gate `pnpm test:gl`: Debian 13.7 + Mesa 25.0.7, `eglinfo` renderer `virgl (ANGLE …)`, GLES 3.0, and a 64×64 draw whose 4096 read-back pixels are non-blank (`docs/guest-gl.md`). Presenting a KMS GL client in the page (`machine.gpu`, `?gl=1&gpu=1`) requires **both** `gl` and `gpu` plus a WebGL2-capable browser; browser gate in `tests/browser/guest-gl.spec.ts`, Node tests in `packages/core/test/scanout.test.ts` and `apps/web/test/present-scanout.test.ts` (bounded scanout canvas, context release, GPU-only display-event dedupe). Guest scanout/frame sizes are bounded to 8192 px/side and 33,554,432 px total in the SDK and page, enforced before Unkernel's canvas/backing/readback allocations, including worker-mode virtio-gpu commands through the guarded worker source, and every GL loader context (including renewals) is released on exit/failure through the per-machine wrapper module (`docs/guest-gl.md`, `packages/core/test/worker-gpu-guard.test.ts`) |
| 2D fallback: no `navigator.gpu`, no adapter, runtime device loss | Playwright WebGPU display tests (3 fallback cases, canvas non-blank) |
| Low-copy `machine.frameView()` | Node test “frameView lends the guest framebuffer without a copy” |
| Kernel in a Web Worker on a cross-origin isolated page | Playwright “runs the kernel in a worker…” |
| Symmetric multiprocessing, 2 CPUs | Playwright “boots a symmetric multiprocessing machine” (`nproc` = 2, `stats().cpus` = 2) |
| Guest audio through Web Audio | Playwright checks `glimmer` opened the PCM (22 050 Hz, stereo) and played |
| Real HTTP from the guest through a Wisp relay | Playwright “reaches the network through an opt-in Wisp proxy” (`example.com`, DHCP `10.0.2.15`) |
| Network is off unless requested | same test asserts no `eth0` without the option |
| One tab owns the persistent disk | Playwright “keeps the persistent disk to one tab” |
| Portable `.wmi` machine definitions and containers | CLI tests: create/pack/inspect/unpack, tamper and path rejection, sidecar copy, boot from both forms. Ed25519 signatures: a changed manifest byte fails `verify` and `inspect`; unsigned images still inspect. Playwright loads a signed container and rejects a post-signing change in the browser loader. A named keyring (`wm key trust/list/untrust`) makes `verify --trusted` accept only a pinned signer and report its name, while an untrusted-but-valid signature is reported distinctly from an invalid one; `unpack`/`boot --require-trusted` refuse unsigned or untrusted images |
| Browser loads a single-file `.wmi` and boots its embedded distro | Playwright “boots a single-file .wmi container loaded in the browser” (WebCrypto SHA-256, in-memory block device) |
| Browser labels and pins `.wmi` signers (F6) | Per-origin IndexedDB trust store (`webmachine-trust`) keyed by SHA-256 SPKI; badge shows `unsigned`, `signed · untrusted`, `signed · trusted (<name>)`, `signed · expired key (<name>)` or `signed · revoked key (<name>)`; trust panel pins/revokes/removes keys and shows each entry's status; `?requireTrusted=1` and the image-UI checkbox reject unsigned, untrusted, expired and revoked uploads without touching the running machine. Playwright “trusts, labels and untrusts a signed .wmi signer in the browser” and “requireTrusted rejects an unsigned .wmi upload…”; Node tests in `apps/web/test/trust-store.test.ts` |
| `.wmi` key expiry, revocation and rotation (2026-12-04) | Keyring entries gain optional `expiresAt`, `revokedAt`/`revokedReason`, `rotatedTo` and a signed `rotation` record (`wm-trust/1`; older entries still load). `wm key trust --expires <ISO>` records a deadline enforced by `verify --trusted`, `unpack`/`boot --require-trusted` with reason `expired`; `wm key revoke <name> [--reason]` keeps a tombstone enforced with reason `revoked` (distinct from `untrust`, which deletes it); `wm key rotate <old> <new> <key> --old-private-key <pkcs8> [--revoke-old]` trusts the successor and preserves a rotation signature verified in `key list`. Unsigned/invalid/untrusted/expired/revoked stay distinguishable via stderr and JSON `reason`; `WM_NOW` moves the clock for tests. The browser store carries the same metadata and rejects expired/revoked signers under `requireTrusted`. ADR-0013; `packages/cli/test/trust.test.ts` (4 new tests) and `apps/web/test/{trust-store,wmi-container}.test.ts` |
| `.wmi` trust bundles (2026-12-24) | `wm key export`/`import` and the signer panel move keys, expiries, revocations and rotation records between the CLI keyring and the browser store in one canonical, unsigned file. Revocations and earlier expiries apply on import; new keys and later expiries need per-fingerprint approval; a name is never rebound to another key. `untrust` and the browser remove action hide the key locally (still untrusted/absent from lists) but keep a removal tombstone exported as a revocation; a live re-pin supersedes it, and import stays monotonic. With `requireTrusted`, an image whose signer is no longer trusted is not restarted, and its suspended or saved sessions are not resumed, including after a reload. Sessions record their origin; older records without a distro URL are kept but refused. A machine already running is left alone. ADR-0017; `packages/{core,cli}/test/trust-bundle.test.ts`, `apps/web/test/{trust-store,snapshot-origin}.test.ts`, `tests/browser/trust-bundle.spec.ts` |
| Invalid `.wmi` upload is rejected without disturbing the machine | Playwright “rejects an invalid .wmi upload…” |
| UI suspend/resume (in-memory snapshot) | Playwright “suspends and resumes a machine in memory” (guest file survives) |
| Durable suspend across reload | Playwright “resumes a saved snapshot after a page reload” (chunk manifest + 12 × 256 KiB records for a 64 MiB guest; 2.93 MB container, reload + *resume saved*); “resumes a legacy single-record snapshot after a page reload” still reads the old `{ bytes }` record |
| Compressed snapshots (gzip container, optional) | Node test “compresses a snapshot, restores it, and rejects damaged containers”: 128 MiB base shell 16.1 MB → 2.95 MB (18.3%), gzip 0.28–0.32 s, decode 0.11–0.28 s, restore 0.18 s; Alpine 3.24 19.0 MB → 3.94 MB (20.8%), 0.28–0.33 s; truncated/flipped/wrong-version data rejected; ADR-0009 |
| Chunked durable snapshots (manifest + SHA-256 per chunk) | `splitSnapshotChunks`/`joinSnapshotChunks` split the unchanged `KWZIP01` container into 4 MiB pieces by default; Node test rejects corrupt/missing/reordered/duplicate/extra/mis-sized chunks by index; Playwright deletes `latest:chunk:2` and gets a clear missing-chunk error. Browser: 128 MiB Alpine + 6 MiB fill 10.35 MB → 3 chunks, save 113.8 ms with 7 IndexedDB transactions, read 57.7 ms + join 24.9 ms in 1 read transaction; ADR-0009 |
| Worker/SMP and custom-kernel persistent-disk snapshots (2026-12-31) | Worker/SMP builds the data disk inside the worker from the spec; Unkernel opens the same IndexedDB store there and checks identity and write generation on restore, and the SDK reads `WorkerKernel.disks` to report `persistence.snapshot`. Inline custom kernels (`kernelUrl`) load their module once in the SDK, read `unkernel.datadisk`, open the `CowDisk` with `openDataDisk()` and pass module + disk to `createKernel()`. `MachineSpec.dataDisk` + `worker` is refused (a CowDisk cannot cross the worker); `persistence: true` reopens the store. The demo records `worker`/`cpus`/`kernelUrl` with a streamed snapshot and omits the 9p mount for worker resumes. Node tests `accepts a worker persistent-disk restore spec` and `refuses an already-open dataDisk in worker mode` (boot and restore) pass; `tests/browser/snapshot-streaming.spec.ts` passes **10/10, 1 skipped** (the gated 2-CPU SMP case: SMP asset absent) on Chromium with isolated ports, including the worker demo suspend/resume/re-suspend/reload/resume and custom-kernel disk cases. ADR-0003 addendum |
| Streaming suspend/resume with bounded SDK memory (ADR-0015, 2026-12-24) | `snapshotToChunks()`/`restoreFromChunks()` and the demo stream guest pages → gzip → 4 MiB chunks → IndexedDB and back. Peak renderer memory above Unkernel's own guest image, guests a quarter full of random data: save 118 → 24, 196 → 23, 368 → 26, 607 → 33 MB and restore 109 → 18, 126 → 17, 242 → 25, 404 → 26 MB at 64/128/256/512 MiB (one sampled run per cell, load 3–5; the restore floor is derived). Restores are 0.06–0.55 s slower. An interrupted, corrupt or failed suspend keeps the previous snapshot. Also fixed: each stored chunk record used to clone the whole container (98.6 MB written for 19.7 MB). `tests/browser/snapshot-streaming.spec.ts`, `packages/core/test/snapshot-stream.test.ts`, `bench/results/2026-12-24T01-57-08-151Z-snapshot-streaming.json` |
| Host↔guest shared folder over 9p | Playwright “shares files between host and guest over 9p” (both directions) |
| Shared-folder directories and durable trees | Playwright “uploads a directory tree over 9p, downloads it, and persists it across a reload”: nested directory upload, `find /mnt/work`, breadcrumb/create-folder, byte-checked download, reload, and API rejection of `..`/absolute/backslash/empty segments; `apps/web/test/shared-folder.test.ts` covers normalisation and both backends |
| OPFS/IndexedDB backend choice and old-store migration | Playwright “uses IndexedDB for the shared folder when OPFS is not chosen” and “migrates root-only IndexedDB shared files without losing them” (`window.__webmachine.sharedFolder.backend`, bare key removed only after the OPFS copy) |
| Two tabs sharing one durable folder (Web Locks + presence) | Playwright `shared-folder-sync.spec.ts`: two pages in one context upload `a.txt`/`b.txt` concurrently, both files are in storage, both 9p trees and both panels, and B reports `tabs > 1`/`otherTabs` plus the “another tab …” notice; a write queues behind another tab's held lock and completes; `?shared-sync=none` reports `coordination: none` and warns once. Node tests `shared-folder-sync.test.ts` cover FIFO order, cross-page mutual exclusion, the 15 s timeout/abort message, the no-Web-Locks fallback and presence/TTL; `shared-folder.test.ts` covers reload-before-write, remote pruning and an unseen file surviving a second tab's write (ADR-0010 §8) |
| Diagnostics, multi-machine and shared folder in Firefox and WebKit | `pnpm test:cross-browser` runs the boot gate, diagnostics drawer, multi-machine page and shared-folder specs in Firefox 159 and WebKit/WPE 27.2: **28 passed, 4 skipped, 1.3 min** (14/2 per engine; the skips are the unstaged-Alpine cases). WebKit/WPE exposes OPFS but every operation throws `UnknownError`, so the shared folder reports `indexeddb`; Firefox's `persist()` prompt is bounded at 2 s instead of blocking boot. Table and gaps in “Cross-browser pages” below |
| Two independent worker machines at once | Playwright “runs two independent worker machines at the same time” (A-42/B-42, both stopped cleanly) |
| Multi-machine lab: 2–4 separate machines, budget and isolation | Playwright `multi-machine.spec.ts` “runs two isolated machines…” and “refuses a machine that would exceed the guest-memory budget”: two cards reach `running` with their own `uname -m` = `aarch64`, API `exec` returns `A-42`/`B-42`, typing in A’s terminal appears only in A, “run in all” passes 2/2, stopping and restarting A leaves B running and executable; `?machines=3&mem=256&budget=512` refuses C with an explicit “exceeds the 512 MiB guest-memory budget” message, never boots it, and lets it start after A stops. Optional Alpine case skips without the image |
| Snapshot and restore (same session, no persistent disk) | Node test “snapshots and restores a machine” (134 MB in 13 ms; restore 52 ms) |
| Snapshot and restore with the persistent disk (same session) | Playwright “snapshots and restores the persistent data disk with a matching identity” (19.8 MB encoded in 54–83 ms for 128 MiB + Alpine, retained CowDisk) |
| Durable persistent-disk suspend across reload | Playwright “suspends and resumes a persistent-disk machine, in session and after reload” (20.1 MB encoded in 30–184 ms; resumed before any boot advanced the disk) |
| Disk identity/generation check is real | same SDK test: after a post-snapshot write + `sync`, reopen is refused with `generation 2, the snapshot has 1` |
| JIT vs interpreter | `bench/results/*.json` |
| Support detection and clear boot failure | `checkSupport()` gate in `WebMachine.start()` |
| v64 x86-64 SDK backend boots Alpine and execs through `V64Machine` | `pnpm test:v64-sdk`; `packages/v64/results/latest.json` |
| v64 SDK attaches an in-memory IDE disk | `V64BootSpec.disk` / `?disk=<MiB>`; Alpine sees `/dev/sda` (64 MiB, 131072 sectors) and random-sector writes read back identical within the session; Playwright test in `tests/browser/v64-demo.spec.ts` |
| v64 SDK snapshot/restore (2026-12-31) | `V64Machine.snapshot()`/`snapshotBytes()` and `V64Machine.restore()`/`restoreBytes()` capture v64 `save_state()` (CPU/RAM/devices/VGA/OVMF vars/TPM store) plus machine config, artifact digests, ISO provenance, serial replay and a persistent-disk write-back reference; `WMV64SNP` container with CRC-32. IdbDisk persists identity UUID + generation in a metadata record (index -1) and OpfsDisk in `meta.json`; writes after a snapshot are refused across reloads. Refused: Wisp networking, media disks, >2048 MiB RAM, exec-in-flight/concurrent snapshot; no compression/chunking or browser gate yet (Node unit tests: snapshot container/checks, IdbDisk reload/generation, real OPFS worker over fake OPFS). ADR-0018; `packages/v64/test/{snapshot,idb-disk,opfs-disk}.test.ts` |
| v64 guest networking over Wisp (real e1000) | `pnpm test:v64-network`: Alpine 3.24 boots with `network: "wisp"`, binds Intel `8086:100e` to `e1000`, DHCPs v64's `192.168.86.100/24` from `192.168.86.1`, reads a default route from `/proc/net/route`, gets `nameserver 192.168.86.1`, and `wget http://example.com` returns `Example Domain` (exit 0, 278–371 ms); `packages/v64/results/network.json` |
| v64 network is off unless requested | Default `network: "none"` passes `net_device: {type:"none"}`; unit test asserts `capabilities.network == []`, and the existing `/v64.html` gate still boots with no NIC |
| v64 SDK boot order: CD-first or disk-first | `V64BootSpec.bootOrder: "cd"` (default, v64 `0x123`) or `"hd"` (`0x312`, requires a disk) so an installed system can boot while driver/tool media stays attached; `iso: "none"` attaches no CD and skips the ISO probe. Unit tests cover validation and the null ISO; `/windows.html?boot=hd&iso=none` is gated in `windows-lab.spec.ts` |
| v64 lab pages expose Wisp networking | `/v64.html?net=wisp&wisp=<relay>` and `/windows.html?net=wisp&wisp=<relay>` add the e1000; both pages keep `none` as the default and show the relay/address in the status bar; Playwright “reaches the network with an e1000 NIC through a Wisp relay” |
| v64 proof runs in scheduled/manual CI | GitHub Actions `x86` workflow: SDK proof + `/v64.html` lab, 3m32s with cached build/ISO |
| D3D9-virgl gate runs in scheduled/manual CI | GitHub Actions `d3d9-virgl` workflow (weekly); dispatch-validated 2026-11-28, clean-runner pass in 8m48s |
| Real-app + i386 D3D9 gates in CI | GitHub Actions `wine-gui` workflow (weekly): wine32 install + PuTTY GUI + 7-Zip + i386 D3D9; dispatch-validated 2026-11-28, 9 min |
| v64 browser lab at `/v64.html` (VGA canvas, serial form, keyboard, Range ISO) | `pnpm test:v64-demo`; `apps/web/v64-results/demo.json` |
| v64 verifies the wasm, display plugin and firmware bytes before v64 starts | `stats().integrity` names `wasm`, `graphicsAdapter`, `bios`/`vgaBios` or `uefiCode`/`uefiVars` as `verified`; `tests/browser/v64-demo.spec.ts` corrupts `seabios.bin` and asserts a `SeaBIOS: SHA-256 mismatch` failure in 0.4 s with no guest boot; unit tests in `packages/v64/test/integrity.test.ts` |
| v64 can verify the whole ISO instead of only recording its digest | Opt-in `iso.verify: true` / `?verifyiso=1`; measured 69 206 016 bytes hashed in 0.62 s and booted from the verified buffer; evidence `apps/web/v64-results/iso-verify.json` |
| v64 SDK has a UEFI (OVMF) firmware option | `V64BootSpec.firmware: "uefi"` swaps SeaBIOS for OVMF, defaults to q35+ACPI (i440fx is supported with v64's `qemu_compatible`), loads vars as a writable buffer; `/windows.html?uefi=1` selects it (`apps/web/src/windows-demo.ts:18-19`); `b30f7bf`, `fc32c86` |
| v64 boots Alpine through OVMF UEFI (gated) | `/v64.html?uefi=1` now sets `firmware: "uefi"`; `capabilities.firmware === "uefi"`, the guest reports `/sys/firmware/efi` (`EFI_OK`) and `/dev/sda`; OVMF is staged by `pnpm setup:v64` and `pnpm setup:v64-demo` with pinned SHA-256; `pnpm test:v64-demo`; evidence `apps/web/v64-results/uefi.json` |
| v64 boots OVMF on i440fx with `qemu_compatible` | `machineType: "i440fx"` + UEFI enables v64's required QEMU PIIX layout automatically (explicit `false` is rejected); `/v64.html?uefi=1&machine=i440fx` booted Alpine in **130.9 s** with `EFI_OK` and `/dev/sda`; opt-in gate `WM_V64_I440FX=1 pnpm exec playwright test tests/browser/v64-demo.spec.ts -g i440fx` |
| v64 SDK takes 1–8 CPUs and >2 GiB guest RAM | `V64BootSpec.cpus` forces ACPI above 1 and `memoryMiB > 2048` uses `extended_memory_size`; 1 CPU is gated, 2+ still stall the Alpine ISOLINUX ISO. On the installed Windows disk `?cpus=2` without the JIT started both APs (APIC 0/1 runnable, IPIs exchanged) but ran the **interpreter** and reached no sign-in in 62.6 min; the same disk with `?cpus=2&smpjit=1` (`V64BootSpec.smpJit` → v64 `experimental_smp_jit`, verified `ir.enabled=1`) reached the lock screen at 6.4–7.1 min and the `wm` Explorer desktop at **16.3 min**, with `NUMBER_OF_PROCESSORS=2`, `wmic cpu` 2 cores / 2 logical processors and working e1000/Wisp HTTP (1 CPU: ~12 min). One profile, one run; no Task Manager Performance capture; nano11 crashed at 4 GiB with the cause open; `b30f7bf`, `01fa6e7` (`experiments/windows/smp/`) |
| v64 SDK has a real TPM 2.0 guest device | `V64BootSpec.tpm` + `pnpm test:v64-tpm` (BIOS+ACPI, 992-byte log) and `pnpm test:v64-tpm-uefi` (OVMF+q35, 2837-byte log): Alpine 3.24 standard/LTS, `/dev/tpm0`, `tpm_crb`, version 2, `MSFT0101`, `tpm-rng-0`, GetRandom, SHA-256 PCR 0; `packages/v64/results/tpm.json` |
| v64 SDK Secure Boot option is wired, not gated | `V64BootSpec.secureBoot` selects OVMF Secure Boot+SMM and Microsoft keys on UEFI/q35; no signed-media boot is committed or measured, so this is not a compatibility claim |
| v64 boots Debian 13's installer to its language screen (second non-Alpine x86 image) | `pnpm test:v64-debian`: Debian 13.8.0 netinst, SeaBIOS/i440fx/1 CPU/1024 MiB, ISOLINUX edited with Tab to add `console=ttyS0`, debconf "Select a language" screen over serial in **76.6–78.9 s**; installer screen only, no install; `packages/v64/results/debian.json` |
| Windows guest: installed, NIC bound, local-account desktop | With the EnterpriseS KMS key the rebuilt ISO9660+Joliet tiny10 media installs: Setup partitions/formats the 40 GiB `IdbDisk`, completes **Copying Windows files** and **Getting files ready for installation 100%** in **2 h 6 min**, reboots and boots the installed **Windows 10 Enterprise LTSC 2021** `10.0.19044.3324`: **Getting devices ready 14% → Getting ready → OOBE “Just a moment…” → “Why did my PC restart?”**. The 5.1 GB IndexedDB store survived because `persisted()` was held true; a CDP `durableStorage` grant was held by `unattended/storage-keeper.mjs`. Follow-up 2026-11-29: `bootOrder: "hd"` + an e1000 driver CD binds the NIC. `pnputil /add-driver D:\e1g6032e.inf /install` (Microsoft Update Catalog `058ba7a4-…`, Intel PRO/1000 8.3.15.0, CAB sha256 `8b3756d5…`) publishes `oem2.inf`, `ipconfig` shows **Intel(R) PRO/1000 MT Desktop Adapter**, `192.168.86.100/24`, gateway/DNS `192.168.86.1`, and `curl http://example.com` returns the real page through the Wisp relay. OOBE then enters its update/account phase and returns to the region page; `C:\Windows\Panther\UnattendGC\setuperr.log` records `[msoobe.exe] COMMIT: failed for plugin LocalUser Plugin with hr=0x800700490` and `StartService for appsvc failed [0x8007042C]`. Follow-up 2026-11-30 (`experiments/windows/oobe/`): the same disk booted HD-first with a tool CD; the OOBE `Shift+F10` console created local administrator `wm` (`net user`/`net localgroup administrators`) and wrote `SetupType=0`, `OOBEInProgress=0`, `SystemSetupInProgress=0`, `ChildCompletion\setup.exe=3`, `SkipMachineOOBE`/`SkipUserOOBE=1` and autologon, then rebooted. One further OOBE update pass ran and completed (“Almost there”); the lock screen listed **wm** and **Administrator**, the wm password produced *Welcome* and an **Explorer desktop**. In a wm console `whoami` = `desktop-8ao4eh5\wm`, `ver` = `10.0.19044.3324`, `query session` = `console wm 1 Active`, `tasklist` shows `explorer.exe`/`dwm.exe`/`sihost.exe` as wm, `ipconfig` still shows `192.168.86.100/24` and gateway `192.168.86.1`, and `curl http://example.com` returns `<title>Example Domain</title>` through the relay. No activation is claimed. Evidence: `experiments/windows/media/results/2026-11-29T18-52-00Z-win-final-firstboot.json`, `experiments/windows/driver/results/2026-11-29T20-26-00Z-win-e1000-oobe.json`, `experiments/windows/oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json` |
| nano11 q35/OVMF BDS retest | A synchronous 598 MB boot-only ISO9660+Joliet rebuild reaches BDS on q35/OVMF (2 vCPU, 1536 MiB) in ~4.5 min, page responsive; BDS then times out starting the CD and falls through to the UEFI Shell. The old BDS freeze used the async 2.3 GB Range CD; the full ISO does not fit a synchronous load, and the trimmed medium is not a complete boot image. `experiments/windows/nano11/` |
| nano11 FAT media throughput and boot.wim trimming | A valid 300 MiB WIM whose `winload.efi` is emptied makes bootmgr read the WIM and then draw its `0xc00000bb` screen; time from `BdsDxe: starting` to that screen is the read. **q35/AHCI, 2 vCPU + smpJit: 28 s (~11 MB/s); 1 vCPU: 18 s (~17.5 MB/s); i440fx/IDE: 80 s (~3.9 MB/s)**. 16/32 KiB FAT32 clusters make OVMF report `failed to load Boot0001 … Not Found`; 8 KiB boots. Reading the original 579 MB `boot.wim` is therefore 34–52 s, not the 25 min the logo suggested: `wimlib-imagex` trimmed it to 284,006,545 B (WinSxS etc.) and 315,076,729 B after restoring `System32/drivers/*`, because WinPE loads `ndis.sys` even without a NIC (`0xc000000f` otherwise); a "minimal" trim is only 7 MB smaller because the deleted paths are hardlinked into WinSxS. The real 579 MB WIM with the own `Autounattend.xml` still shows only the TianoCore logo for 15–22 min on q35 (1 and 2 vCPU, `cpuFeatures: x86-64-v2`, 2048 and 4096 MiB) and for 35 min on i440fx/IDE, and writes nothing to the 40 GiB IdbDisk; the untrimmed and trimmed WIMs behave the same, so the post-handoff winload/WinPE phase — not the FAT/AHCI read — is the open blocker. No Setup UI or install is claimed. `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-11-30-throughput-and-minimal-wim.json`, `results/2026-11-30-install-attempts.json` |
| nano11 boots the Windows boot manager from a FAT ESP under OVMF | `V64BootSpec.mediaDisks` attaches a 2.55 GB MBR/FAT32 EFI System Partition (built by `experiments/windows/media/build-fat-media.py` from the UDF tree) as `hda`, target 40 GiB `IdbDisk` as `hdb`. BDS reaches `Boot0001 "UEFI v86 ATA HD"` from q35 AHCI and **starts it** after 218 s; a probe with `boot.wim` replaced by zeroes draws the Windows Recovery UI `0xc00000bb` (`\windows\system32\boot\winload.efi` missing), so bootmgfw, BCD and the ramdisk handoff run under v64. With the real 579 MB `boot.wim` the canvas stayed on TianoCore for 25 min (2 vCPU); later runs measured the WIM read itself at under a minute and located the stall after the handoff (see the throughput row). WinPE/Setup was **not** reached, so no install is claimed. `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-11-30T09-00Z-nano11-fat-media.json` |
| 25H2 WinPE is the nano11 blocker; a 19044 WinPE reaches Setup on the same FAT ESP (measured 2026-11-30) | Control on the identical medium/machine (MBR type 0xEF, FAT32 8 KiB, OVMF q35/AHCI, 1 vCPU, 2048 MiB, HD boot, 40 GiB `IdbDisk` on `hdb`, no CD): tiny10's `sources/boot.wim` (Windows 10 19044, 421,782,351 B, sha256 `cbcca3c2…`) is `running` at **+31 s**, paints a full-screen Setup background at **+151 s** and the **Windows Setup language page at +181 s** (880-file image re-verified with pyfatfs). The same setup with nano11's 25H2 `boot.wim` paints only TianoCore for 15–35 min. nano11's `install.esd` + source tree with tiny10's WinPE reaches "Setup is starting" (+188 s) and Windows 10 Setup's *Load driver / media driver missing* page (+489 s) with no target write — the old Setup rejects the 25H2 tree. A winpeshl→cmd→`diskpart` probe captured with `wimlib-imagex --boot` writes **4.3 MB** to the target from the 19044 WinPE (+543 s) but the identically instrumented 25H2 `boot.wim` never starts user mode (TianoCore logo from +36 s to +306 s, store 72 KiB), so the 25H2 kernel stops **before WinPE user mode**. The full tiny10 tree on the same FAT ESP also proves the path end to end: answer file consumed, image selected, target partitioned, "Copying Windows files (0%)" at +740 s (store 72 KiB → 1.4 MB). v64's OVMF/display handoff, the FAT ESP, bootmgr/BCD and winload are all proven; the remaining blocker is the 25H2 WinPE kernel after handoff. No nano11 install is claimed. `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-11-30-tiny10-fat-control.json`, `results/2026-11-30-nano11-esd-tiny10-winpe.json`, `results/2026-11-30-winpe-diskpart-probe.json`, `results/2026-11-30-tiny10-uefi-fat-install.json` |

| Host-applied nano11 25H2 preloaded into an `IdbDisk`; the boot boundary is now byte-exact and narrowed (2026-12-01) | `wimlib-imagex apply` of nano11's `sources/install.esd` index 1 into a fresh 8 GiB NTFS grown to 15 GiB (`ntfsresize`), an MBR disk image (16 GiB, 6.9 GB allocated: p1 LBA 2048/204 800 sectors type 0xEF FAT32 with `efi\boot\bootx64.efi`, p2 LBA 206848/33 347 584 sectors type 0x07 NTFS), and `preload-disk.mjs` streaming it with 1 MiB Range requests into `v64-disk:win11-25h2-hdb` (**16 384 chunks scanned, 7 057 stored / 7 399 800 832 B in 194 s**; MBR 0x55AA, 0xEF/0x07, FAT32 and NTFS read back in-page and from a fresh context). Phase 1: tiny10 19044 WinPE from a 731 MB trimmed FAT media (`--exclude sources/install.esd`) finds the volumes by content — diskpart cannot re-letter an MBR 0xEF ESP, the first `assign letter=S` was a no-op and `bcdboot` exited 87 — and writes **23 files / 10 539 640 B** and a 20 480 B BCD at script +290 s. Phase 2 (`--no-media`, target = hda): OVMF starts the preloaded ESP (`BdsDxe: … starting Boot0001 "UEFI v86 ATA HD"`); the 19044 boot manager substituted on it draws bootmgr's **`0xc0000428`** recovery screen by +136 s, i.e. it read the BCD and `winload.efi` from the preloaded NTFS. **Guest SHA-256 equals the ESD files** (`winload.efi` `c7986d85…`, 3 265 376 B; `ntoskrnl.exe` `6975ad86…`, 12 953 032 B; hashed by a zig-built `hash256.exe` injected into the WinPE because the trimmed image has no certutil), so the apply + preload + read path is byte-exact. The image's own 25H2 boot manager paints nothing for 9+ min; `hypervisorlaunchtype off` turns that silent hang into the same `0xc0000428` screen, while `nointegritychecks`/`testsigning` hangs on `BdsDxe` again. `--faketime 2025-09-01` (WinPE prints `Mon 09/01/2025`, so the offset reaches the RTC) still gives `0xc0000428`; the ESD winload is unmodified (Authenticode digest `752cc686…` equals its PKCS#7, Production PCA 2011). No Windows user mode, OOBE or desktop is claimed; the open question is the 0xc0000428 policy for an intact signed winload. `experiments/windows/nano11/FAT-MEDIA.md`, `experiments/windows/nano11/preload-disk.mjs`, `apps/web/vite.config.ts`, `experiments/windows/nano11/results/2026-12-01-host-apply-preload-boot.json`, `results/2026-12-01-phase1-bcdboot-complete.png`, `results/2026-12-01-phase1-file-hashes.png` |

| Windows bootmgr rejects a byte-exact, signed, WinVerifyTrust-trusted OS loader under v64 (measured 2026-12-01) | Ten measured combinations (25H2 vs 19044 boot manager × NTFS vs FAT loader × default/`nointegritychecks` × hypervisor/VSM/isolation × MBR vs GPT × clock 2026-12-01 vs 2025-09-01) never reach a Windows boot screen: bootmgr paints **`0xc0000428`** (or hangs on `BdsDxe` with integrity checks off). The inputs are proven clean: guest SHA-256 of `winload.efi` (`c7986d85…`), `ntoskrnl.exe` (`6975ad86…`), `\Windows\Boot\EFI\bootmgfw.efi` (`d8ee3eb9…`) and `bootmgr.efi` (`522a918a…`) equal the ESD files; 10.8 MB and 3.2 MB files copied to the ESP hash identically; Windows' own `WinVerifyTrust` (zig-built `verifytrust.exe`) returns `0x0` for `winload.efi`, `ntoskrnl.exe` and `kernel32.dll` inside the guest; `--faketime 2025-09-01` reaches the guest RTC (`CLOCK-AT-LAUNCH Mon 09/01/2025`) and changes nothing. A zig-built `hash256.exe` (SHA-256 verified against `sha256sum`) made the hashes possible; `dump-idb-chunks.mjs`/`patch-idb-chunks.mjs`/`gpt-chunks.py` convert the preloaded disk MBR→GPT in place over the same offsets (verified chunks) so bcdboot runs on a GPT ESP. Two anomalies are recorded: **bcdboot writes an unsigned, different boot manager** (`7dda1f26…`, 2024-09-17 build) than the image's own (`d8ee3eb9…`, 2023-06-16), and the same 19044 loader boots from its ramdisk WIM minutes earlier. The remaining defect is the boot manager/emulator handoff, not the image or the preload. `experiments/windows/nano11/FAT-MEDIA.md`, `experiments/windows/nano11/results/2026-12-01-boot-verification-matrix.json`, `results/2026-12-01-verifytrust-results.png`, `results/2026-12-01-applied-bootfiles-hashes.png`, `results/2026-12-01-fat-integrity-and-bootmgr.png`, `results/2026-12-01-gpt-bcdboot.png` |

| BIOS (SeaBIOS) boot of the host-applied 25H2 image reaches the Windows boot logo; the UEFI loader rejection is UEFI-specific (measured 2026-12-01) | The repo's working installed-Windows desktop ran SeaBIOS, and the 25H2 image ships `\Windows\Boot\PCAT\bootmgr` + `\Windows\System32\winload.exe`. `mbr-chunk.py`/`patch-idb-chunks.mjs` restore an MBR with the NTFS partition **active** (disk signature f14acc31 kept, stale GPT backup zeroed); WinPE runs `bootsect /nt60 <NTFS>: /mbr` and `bcdboot <Windows> /s <NTFS>: /f BIOS` (`\boot\bootmgr`, `\Boot\BCD`, entry `Windows 11` → `\Windows\system32\winload.exe`). SeaBIOS first reported the Microsoft MBR message `A disk read error occurred` on q35/AHCI and i440fx/IDE even with correct CHS; the cause was **`mkntfs` writing NTFS BPB `hidden sectors = 0`** (the VBR locates the volume through it). Patching bytes 0x1C–0x1F of the NTFS boot sector to **206848** lets the chain run: SeaBIOS → MBR → VBR → `bootmgr` → **Windows boot logo (1024×768, four blue squares) at +201 s**, and the **BIOS boot manager accepts `winload.exe` (no `0xc0000428`)**, proving the UEFI rejection is UEFI-specific. The BIOS boot then stalls with a static logo (CPU executing) and no boot menu even with `displaybootmenu Yes`/`sos on`/`bootlog on` — before the BCD is enumerated, only on the `IdbDisk` (the same boot manager reads a 423 MB WIM from the memory media in <1 min, and Windows' drivers read/write the IdbDisk correctly). Next: COM1 boot debug, EIP sampling at the stall, or a synchronous read cache in `IdbDisk`. `experiments/windows/nano11/FAT-MEDIA.md`, `experiments/windows/nano11/results/2026-12-01-bios-boot.json`, `results/2026-12-01-bios-windows-boot-logo.png`, `results/2026-12-01-bios-disk-read-error.png`, `results/2026-12-01-bios-bcdboot.png` |

| BIOS boot manager loads and runs an application from the IdbDisk; the 25H2 loader is the remaining blocker (measured 2026-12-01) | Control for the BIOS stall: the ISO's `\boot\memtest.exe` (1.2 MB) was added to the media (`build-fat-media.py --put`), copied to `<NTFS>:\boot` by WinPE and `{default}` pointed at it. SeaBIOS then **runs the Windows Memory Diagnostics Tool from the IdbDisk**: full 1024×768 screen, `Running test pass 1 of 2: 20% complete`, `No problems have been detected yet`, CPU linear IP advancing `0x982295 → 0x9822a1`. So `bootmgr`, the BCD read, the volume reads, the AppImage load/verification and the jump all work on this disk, and the fixed-address spin (`0xb00a20dc`, above the 2 GiB guest RAM, CS base 0) is specific to **25H2's `winload.exe`** — the same loader class the UEFI boot manager rejects. The remaining blocker is the 25H2 loader/kernel under v64, not the host apply, the IndexedDB preload, the BCD or the boot manager; a Windows 10 19044 image through the same pipeline (the class that reached a desktop in an earlier session) needs ~7.8 GB for the image plus ~7 GB for the preload, which was not free. `experiments/windows/nano11/FAT-MEDIA.md`, `experiments/windows/nano11/results/2026-12-01-bios-boot.json`, `results/2026-12-01-bios-memtest-from-idbdisk.png`, `results/2026-12-01-bios-windows-boot-logo.png` |

| **Windows 10 LTSC reaches the Explorer desktop from a host-applied, IndexedDB-preloaded disk under SeaBIOS** (measured 2026-12-02) | The 19044-class image (tiny10 `install.esd` index 1) is applied on the host with wimlib into a 12 GiB NTFS (`mkntfs -Q -p 2048`; without `-Q` mkntfs zero-fills the volume and filled the host), preloaded at chunk 1 (**8 202 chunks / 8.2 GB in 356 s**) behind an MBR with one active NTFS partition (`gpt-chunks.py`/`mbr-chunk.py` + `patch-idb-chunks.mjs`), given BIOS boot files from WinPE (`bootsect /nt60 /mbr` + `bcdboot /f BIOS`). SeaBIOS q35: bootmgr → logo (+201 s) → "Starting services" (+13 min) → "Getting ready" (+24 min); the run window stopped it mid-OOBE, and the next boot's setup dialog was cleared with the offline `ChildCompletion\setup.exe = 3` fix. The OOBE skip (`experiments/windows/oobe/skip.cmd`, run from an OOBE Shift+F10 console driven by `--scancodes 42,68,196,170` + `--type`) created the local admin `wm` and set `OOBEInProgress=0`; the page's drive letters differ from WinPE's (`C:` not `D:`). With `NoLockScreen=1` + `AutoAdminLogon` (computer name read from the hive) the disk boots to the sign-in screen and a typed `Wm2026Lab#` reaches **"Welcome" and the Explorer desktop** (wallpaper, icons, taskbar, clock). A full Windows session with **no installer run in the browser**, and the same disk re-boots to the desktop repeatedly. `results/2026-12-02-ltsc-desktop.png`, `...-ltsc-signin.png`, `...-ltsc-oobe-skip-console.png`; `experiments/windows/nano11/FAT-MEDIA.md` |
| **The 25H2/24H2 HAL deadlock is the HPET timer-0 interrupt, not a missing id-`0xb` device** (measured/static, 2026-12-04) | `HalpTimerInitializeClock` polls the selected HPET timer's ack at `[timer+0x40]` for 30 ms; on timeout it reaches `test byte [timer+0xb8],0x10` and sets `P4 = 0xC0000001`, `P3 = 25`, producing the measured `0x5C(0x110, timer, 25, 0xC0000001)`. Verified at 25H2 `0x544577`/`0x5445b2` and 24H2 `0x5043c7`/`0x504402` in the extracted kernels (public 24H2/Win10 PDBs + byte-matched 25H2). The id-3/`0x170` HPET entry satisfies `HalpFindTimer(3,0x160,...)`; the missing id-`0xb` is an optional platform/Hyper-V clock source with a complete HPET fallback, so it is not the blocker. Fix class: make v64's Q35 HPET deliver comparator-0/phase-0 interrupts (or expose the HPET as non-legacy so the IOAPIC routes the GSI). `docs/research/hal-device-gap-2026-12.md` |
| **Windows 11 24H2 reproduces the 25H2 HAL deadlock; the failure is not 25H2-media-specific** (measured 2026-12-04) | A host-applied 24H2 evaluation image was preloaded onto the working LTSC disk's boot structure. Two host-side pitfalls were measured: mkntfs writes a stub VBR (its "This is not a bootable disk" text is the stub, not SeaBIOS), and a fresh mkntfs+wimlib volume still fails the real VBR with "A disk read error occurred" while the working LTSC volume with the same MBR/VBR/geometry boots — so the 24H2 WIM was applied over a copy of the LTSC volume, keeping its VBR/`\bootmgr`/`\Boot\BCD`/MFT. 24H2 then reaches the Windows logo and deadlocks at HIGH_LEVEL (`TPR=0xF0`, `IF=0`) in the same HAL request path as 25H2, but **without** a `KeBugCheckEx` (no 0x5C). The HAL device-configuration gap is therefore a Windows 11 24H2+ v64 platform issue; different media will not avoid it. `experiments/windows/nano11/FAT-MEDIA.md` |
| **25H2 on the LTSC-25H2 volume reproduces the 0x5C; the HAL device trace names the wait (measured 2026-12-04)** | nano11 25H2 (`install.esd` index 1) applied over the working LTSC 12 GiB NTFS, preloaded as `v64-disk:win25-v2` (**10 373 chunks / 10.37 GiB in 693 s**) and booted SeaBIOS q35/AHCI 2 vCPU/2048 MiB. Logo at +61 s; `KiBugCheckData [0x5c,0x110,0xfffff79f4000a9c0,0x19,0xc0000001]`, `KeBugCheckEx` return `base+0x544519` (HalpRequestDevice, not the phase-0xE block), then the reset path wedges at `base+0x5420dc` with **TPR 0xF0, EFlags 0x46 (IF=0), CR0 0x80050031, CR3 0x1aa000, 0 serial bytes**; the canvas stays on the logo. A WM-WATCH-RIP extension to the v64 Rust core recorded the whole registry path: **7 descriptors inserted** (ids/flags 5/0x1006007, 1/0x2, 3/0x170, 3/0x170, 3/0x2, 7/0x6863, 0xc/0x210131), **no id 8 and no id 0xb**; the ACPI lookup (RVA 0x55d650) runs (DMAR NULL, APIC×3 found, FACP found, HPET found, WDAT/WDRT NULL) and all 21 `HalpLookupDevice` calls are recorded. The id-0xb/0x220 and id-8/0x60 lookups fail; the selector falls back to the id-3 HPET entry, `0x54640c` derives id 0xc, and the phase-0xE request fails the post-wait check at `0x54457d`: `[device+0xb8]=0x46`, bit 0x10 clear → `0xc0000001`. **All three bit-0x10 setters had zero hits**, including the pageable ACPI/registry configuration path; the check is the timeout fallback for a phase-0 interrupt that never arrives (next row). Static: the only list inserter (0x55d78c) has 11 direct callers with immediate ids 1,3,3,5,7,8,8,8,0xc,0xd,0xf — **no 25H2 ntoskrnl builder writes id 0xb**, and the id-8 HPET timer builder is Hyper-V-only (CPUID 0x40000003). Corrects the earlier "0x55d650 never runs" (first-batch logging artifact) and adds base-voted low-16 RIP analysis (`analyze-watch.mjs`). `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-04-25h2-hal-deadlock.{json,png}`, `results/2026-12-04-25h2-hal-watch.txt`, `v64-wm-watch.patch` |
| **25H2 HPET fix: the 0x5C is the phase-0 interrupt, not a missing device (measured 2026-12-04)** | The blocker is not the missing id-0xb device (no x64 built-in registers it) but the HPET phase-0 interrupt. The HPET was armed (T0_CONF `0x8134` INT_ENB/32-bit, comparator expired, counter past it) with GEN_CONF `0x3` (legacy route), and v64 raised the 8259 IRQ 0 and I/O APIC input 0, while the HPET specification puts legacy timer 0 on input 2 and v64's MADT declares no override (corrected 2026-12-24; that the HAL waited on input 2 is inferred), so the 30 ms `[timer+0x40]` poll timed out and the fallback state check (`[timer+0xb8]=0x46`, bit 0x10 clear) bugchecked. Clearing GCAP_ID bit 15 (non-legacy) and masking LEG_RT_CNF makes `HalpHpetDiscover` assign a dedicated GSI from `Tn_INT_ROUTE_CAP` (20-23), which v64 already routes: after the change the same `win25-v2` boot shows **no 0x5C**, `genConf=0x1`, **t0Conf `0xa934` (INT_ENB | 32-bit | INT_ROUTE 20)**, the comparator re-armed and tracking the counter, final **TPR 0, EFlags 0xa03 (IF=1), 18 480 IPIs sent / 18 239 received**, canvas logo+spinner. Windows 11 25H2 passes `HalpTimerInitializeClock` and keeps booting (no OOBE/desktop claimed). The Windows 10 LTSC control boots under the same config (`t0Conf 0xa934`, TPR 0/IF=1, 42 282 IPIs, no bugcheck), so the change is not a 25H2-only hack in this 6-minute control. `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-04-25h2-hpet-fixed.{json,png}` |
| The HPET fix is part of the default v64 build (2026-12-24) | `pnpm setup:v64` builds pin `bc033e2` plus `patches/v64/` (ADR-0014) and records the patch names and SHA-256 in the staged manifest; diagnostics are opt-in (`--diagnostics`). A dirty, half-patched or rebuilt cache is detected and replaced. `pnpm test:v64-patches` drives the patched HPET registers and fails 3/3 on the unpatched pin. Alpine on Q35 keeps the `tsc` clocksource and shows no measurable boot-time change over 4 pairs (median 148 s unpatched, 149 s patched, host load 3–9). The code equals the build that booted Windows; the default build without diagnostics has not booted Windows itself. `packages/v64/results/hpet-linux.json` |
| v64's instructions compared with a real CPU (2026-12-24) | `pnpm test:v64-diff` runs the same bytes on the host CPU (i5-8365U), in v64's interpreter and in its JIT, in 64-bit user mode. 1.6 million cases per mode (seed 2) and 0.64 million on a second seed: no interpreter/JIT differences and nothing outside 29 triaged divergences, mostly x87, each checked against a predicted wrong value or bound. Integer, atomic, SSE and AVX results match apart from rare edge cases, so nothing here explains a boot hang. x87 and MMX have no JIT templates. Candidate fixes are in `tests/x86-diff/proposed/`, not applied; `0003-x87.patch` also changes code shared with untested 32-bit modes. Not covered: 32-bit modes, system instructions, interrupts, paging changes and cross-core ordering. The gate skips without a v64 build and is not in CI, because the reference is one Intel CPU. `tests/x86-diff/README.md` |
| IdbDisk writes coalesced in a dirty-chunk cache: 11.7 → 311 MB/s (2026-12-02) | The old path did a 1 MiB read-modify-write, a structured clone and two IndexedDB transactions per guest write on the renderer thread that runs guest code (11.7 MB/s, 5.6 ms per 64 KiB set; both vCPUs spinning on the ATA status register, a 6.3 GB profile phase with a ~9 min floor). `packages/v64/src/idb-disk.ts` now caches dirty 1 MiB chunks, commits them on the guest's ATA FLUSH CACHE, `close()`/`destroy()` and a 1 s timer, caps the window at 32 MiB, keeps the v1 record format (preload/dump/patch tools unchanged), propagates read errors instead of zeroes, and refuses `mark`/`get_state`/`set_state` while dirty; ADR-0007 is revised. Measured 311 MB/s and 0.07 ms per set; the installed image still boots to the desktop through it (~+423 s sign-in, ~+1023 s desktop). `packages/v64/test/idb-disk.test.ts` (7 tests), `docs/decisions/0007-v64-persistent-disk.md` |
| OPFS block backend, migration and a measured Windows boot on it (2026-12-02) | OPFS `FileSystemSyncAccessHandle` measures 10 µs per random 4 KiB write versus 2.2 ms for the 1 MiB IDB read-modify-write (~220–380×) and 223–274 MB/s sequential. `packages/v64/src/opfs-disk.ts` + `opfs-worker.ts` keep v64's callback contract with a **worker-owned sync handle**, one directory of lazily created **16 MiB segments** (quota follows touched data), 64 open handles, serialised worker requests, a 1 s flush and `V64BootSpec.disk.backend: "opfs"` / `?backend=opfs`. `migrate-idb-to-opfs.mjs` copied the installed image (**10 215 chunks / 10.7 GB in 184–245 s**); the same Windows then booted on it: sign-in ~+602 s, **Explorer desktop ~+1082 s** (IDB: ~+423 s / ~+1023 s), so reads are byte-correct and the boot is read-heavy, while the small-write phases that dominated the first boot gain the 220–380×. ADR-0012; `tests/browser/opfs-disk.spec.ts`; `results/2026-12-02-ltsc-desktop-opfs.png` |
| Native aarch64 Wine 10.0 in the Debian guest | `pnpm test:wine`; `experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json`: `ARM-42` 5/5, median 506 ms |
| x86-64 Wine 10.0 under Box64 in the same guest | same report: `X64-42` 5/5, median 42.3 s (first 6.7 s), 83.7× native |
| Wine packages and the x64 prefix survive a guest reboot | same report: data-disk overlay, `dpkg-query` after reboot, `X64-42` in 39.0 s |
| FEX/Hangover ARM64EC x86-64 Wine startup vs Box64 | **passed**: 8 GiB disk, Hangover 11.16/FEX `X64-42` 5/5 median **66 ms** vs Box64 42.3 s (~641× faster); `experiments/fex/results/2026-11-28T15-00-06Z-fex-hangover.json` |
| 32-bit D3D9 over the browser guest's virgl | **passed, byte-exact**: i386 HAL + `virgl (...)`, `fnv1a32=7a1f26c5`, 6.6 s sample; needs MSAA/sRGB Mesa overrides; `pnpm test:wine32-virgl`; `experiments/wine32-virgl/results/2026-11-28T19-15-41Z-wine32-virgl.json` |
| 32-bit Direct3D 9 under Hangover WoW64/Box64 | **passed 3/3, byte-exact**: i386 HAL device, `Present` S_OK, inside `RGB(191,32,32)`, outside `RGB(0,0,64)`, `fnv1a32=7a1f26c5`, llvmpipe/Xvfb, 11–30 s/run; `pnpm test:wine32-d3d9`; `experiments/wine32-d3d9/results/2026-11-28T18-48-43Z-wine32-d3d9.json` |
| Real Windows apps: PuTTY + 7-Zip under Hangover WoW64 | **passed**: PuTTY `"PuTTY Configuration"` 450x410 window; 7-Zip 24.08 silent install (8.5 s), `"7-Zip"` 592x416 window, and a 200 KB `a`/`t`/`x` archive round trip with identical SHA-256; 64-bit PuTTY page-faults under ARM64EC/FEX; `experiments/wine-gui/results/2026-11-28T18-56-46Z-wine-gui.json` |
| 32-bit i386 PE under Hangover (WoW64) | **passed via Box64**: `X86-32` 5/5 median **683 ms** (18.5× native; earlier 634 ms), 8 GiB disk, `HODLL=wowbox64.dll`. `HODLL=libwow64fex.dll` loads and starts FEX, then crashes `c0000005`; `experiments/wine32/results/2026-11-28T18-28-03Z-wine32.json` |
| Direct3D 9 device + byte-checked frame under Hangover/wined3d | **passed 3/3 on Mesa llvmpipe, not virgl**: HAL device, `Present` S_OK, inside `RGB(191,32,32)`, outside `RGB(0,0,64)` (clear), `fnv1a32=7a1f26c5` every run; `experiments/d3d9/results/2026-11-28T15-48-41Z-d3d9.json`, `docs/d3d9.md` |
| i386 D3D9 over hardware virgl (UHD 620) | **passed, byte-exact** on shard with root-filesystem profile `/home/agent/wm-profiles/wine32-hw-retry3` (153 GiB free before run): host `ANGLE (Intel ... UHD 620)`, Wine `virgl (ANGLE (Intel ...))`, inside `191,32,32`, outside `0,0,64`, `fnv1a32=7a1f26c5`; Hangover install 435.818 s, wineboot 704.845 s, sample 11.763 s, outer total 1368.076 s; `experiments/wine32-virgl/results/2026-11-28T20-30-58Z-wine32-virgl.json` |
| WebGPU + guest GL on RX 9070 XT (RDNA4/RADV) | **passed**: adapter `amd/rdna-4` (no fallback), page+offscreen byte-exact, `test:webgpu` 6/6; 600 frames at 640×480: WebGPU 0.305/0.425 ms vs 2D 0.385/0.530 ms; guest GL 4096/4096; D3D9-virgl 1/1 `7a1f26c5`; `bench/results/2026-11-28T20-52-08Z-host-gpu-neurovoid.json` |
| D3D9 over hardware virgl (Intel UHD 620, ANGLE/Vulkan) | **passed**: native ARM64 D3D9, host WebGL2 `ANGLE (Intel, Vulkan 1.4.335 (UHD 620 ...))`, Wine `GL_RENDERER: virgl (ANGLE (Intel ...))`, inside `191,32,32`, outside `0,0,64`, `fnv1a32=7a1f26c5`, 4.49 s sample, 443 s cold; `experiments/d3d9-virgl/results/2026-11-28T19-30-07Z-d3d9-virgl.json` |
| D3D9 over the browser page's virgl/WebGL2 | **passed 3/3, byte-exact**: wined3d logs `GL_RENDERER: "virgl (...)"`, HAL device `Red Hat VirtIO GPU`, `Present` S_OK, inside `RGB(191,32,32)`, outside `RGB(0,0,64)`, `fnv1a32=7a1f26c5` (same as llvmpipe), ~1.8 s per run. Needs two guest Mesa overrides: hide `GL_ARB_texture_multisample` and the sRGB extensions (otherwise the readback is linear-to-sRGB encoded). `experiments/d3d9-virgl/README.md`, `docs/d3d9.md` |
| **25H2 boots past OOBE to the Windows 11 lock screen and first logon (measured 2026-12-29)** | Offline `SYSTEM` hive edit (`Setup\Status\ChildCompletion\setup.exe` 1→3, `oobe.exe=3`) cleared the 2026-12-24 setup dialog on `v64-disk:win25-v2`. `run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048 --disk 12289 --diskname win25-v2 --parallel --bare-metal --no-hpet`: `msoobe.exe` OOBE runs, paints "Just a moment...", then fails creating the default account (`0x80070015`, OOBE `0x80004005`); no bugcheck, Run A final sample TPR 0 / IF=1 / RIP `0x2297ff22`. A Shift+F10 console (25 ms-paced raw scancodes) created local admin `wm` and set `SetupType=0`, `SystemSetupInProgress=0`, `OOBEInProgress=0`, deleted `CmdLine`, `GeneralizationState=7`, `SkipMachineOOBE=1`, `SkipUserOOBE=1`; `shutdown /r /t 1 /f` reset (`lastReset` `cf9`, count 1). The next boot reached the **Windows 11 lock screen** (+3550 s), **Administrator "Welcome"** (+3640 s) and **explorer.exe** running (19:20Z); the VGA canvas was black after Welcome, so a visible desktop is **not** claimed. Final state `running`, TPR 0, no bugcheck. A separate 8-min run on the preserved 24H2 disk (`v64-disk:win24-overltsc`, default HPET) no longer shows the HAL deadlock (animating logo/spinner, TPR 0, EFlags 0x286 IF=1, IPI 40 193/44 356, no reset; still boot logo at 8 min). `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-29-25h2-oobe-to-signin.json`, `results/2026-12-29-25h2-lock-screen.png`, `results/2026-12-29-25h2-signin-welcome.png`, `results/2026-12-29-24h2-hpet-fixed.json` |
| **Windows 11 25H2 desktop renders visibly on v64 (measured 2026-12-31)** | A 120-min run on `v64-disk:win25-v2` (`run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048 --disk 12289 --diskname win25-v2 --port 4310 --parallel --bare-metal --no-hpet`, 14:21:22Z–16:21:40Z) paints a **1024×768×32 desktop at 15:33:55Z (~+4354 s)**: dark desktop, `tzsync.exe`/`net.exe` console windows, File Explorer window and **Task Manager with its populated process list** at 15:46:38Z, visible until 15:56:47Z (22.9 min). v64's `bochs_vga` (1234:1111, bound to `Microsoft Basic Display Adapter`/`BasicDisplay`) has only two modes all run — 1024×768×24 until 14:39:40Z, then 1024×768×32 — with **no VGA mode write at either black transition** and the guest itself zeroing VRAM. The black after Administrator Welcome (15:00:15–15:33:55Z) is **Windows monitor power-off** (`Kernel-Power` event 566, Reason 12 at 15:00:08Z; wake Reason 31 at 15:14:39Z after input) plus a **~28-min user-session shell initialisation** (`explorer.exe` starts ~15:05Z; host load ~23) — more wall-clock time, not a display-mode failure. The second black (15:56:51Z→end) is another monitor power-off (event 566 at 15:56:52Z, 42.2 min after the wake / 40.7 min after the last key), framebuffer zeroed, no input to wake it. Shell defects remain Windows/nano11-side: `ShellHost.exe` crash-loops (`c0000409` in `ControlCenter.dll 0.0.0.0`) and `Explorer.EXE` crashes (`c0000409` at `Explorer.EXE+0xd7384`), explorer exits by 15:49:20Z while `dwm.exe`/`Taskmgr.exe` stay visible. Kernel healthy at end: `running`, no bugcheck, no reset, serial 0 B, TPR 0, ISR [209]. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-31-25h2-desktop.json`, `results/2026-12-31-25h2-desktop-task-manager.png`, `results/2026-12-31-25h2-desktop-run1-events.txt` |
| **25H2 desktop run2: faster paint, keep-alive, monitor wake test PASSED; shell crashes persist (measured 2026-12-31)** | On a quiet host the same `v64-disk:win25-v2` (same flags) paints the desktop background at **20:05:55Z (+819 s)** and **Task Manager + process list at 20:19:22Z (+1626 s)** (vs +4354 s in run1), with the adapter staying 1024×768×32 from 19:56:04Z and no VGA mode write at monitor off/wake. **Wake test**: keep-alive off → `Kernel-Power` 566 Reason 12 monitor-off at **20:37:42.531Z** (framebuffer zeroed, canvas lit=0); one **Shift** keypress at 20:38:05.795Z gives event 566 Reason 31 at **20:38:06.072Z** (off 23.48 s) and the same Task Manager desktop repaints at **20:38:09.888Z**; a 90 s Shift keep-alive then keeps it visible past the ~15.8 min idle timeout (still lit 784 290 at stop 20:54:56Z). **Shell still broken**: `ShellHost.exe` fails-fast `c0000409` in `ControlCenter.dll` (`XamlApplication.cpp` line 143; crashes 20:15/20:33/20:47/20:53Z) and `Explorer.EXE` fails-fast `c0000409` in `tray.cpp` line 737 (20:19:30Z) even with low load and no StateRepository 7022 (other service timeouts remain). No taskbar/Start; Win key/Win+R do not work; Ctrl+Shift+Esc and mouse clicks work. **No auto-login**: Winlogon has no AutoAdminLogon; lock screen needed Space twice; only Administrator has a profile (`wm` has none, not logged in). Kernel healthy: no bugcheck, no reset. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-31-25h2-desktop-run2.json`, `results/2026-12-31-25h2-run2-task-manager-stable.png`, `results/2026-12-31-25h2-run2-wake-restored.png` |
| **25H2 run3: ServicesPipeTimeout=300000 fixes SCM service timeouts but not the ShellHost/Explorer crash (measured 2026-12-31)** | Offline hivex edit added `HKLM\SYSTEM\ControlSet001\Control\ServicesPipeTimeout = 300000` to `win25-v2` (36-run idb-ntfs patch, read-back verified; pre-patch hive kept). Boot on the same flags: lock screen +543 s, Welcome ~+640 s, **desktop background +768 s**. Service-start timeouts drop measurably (no 7009 45 s/30 s timeouts, no StateRepository 7022/ServiceHang; only SCM 7000 edgeupdate and 7022 Storage Service), yet `ShellHost.exe` still fails-fast `c0000409` in `ControlCenter.dll+0x123066` (21:23:13Z) and `Explorer.EXE` `c0000409` at `Explorer.EXE+0xd7384` (21:23:58Z); no taskbar/Start, solid background + cursor to stop at 21:27:56Z, kernel running, no bugcheck. Keep-alive must use mouse deltas (5× Shift opens Sticky Keys). Conclusion: the shell crash is not the 30 s SCM/StateRepository timeout; remaining suspect XAML/AppX activation or a missing nano11 shell component. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-31-25h2-desktop-run3.json`, `results/2026-12-31-25h2-run3-sticky-keys-keepalive.png` |
| **25H2 shell phase 3: Administrator has zero per-user AppX packages; Task Manager triggers XAML.CBS registration (244 s), shell fix not boot-tested (measured/static, 2026-12-31)** | Offline StateRepository (`results/2026-12-31-25h2-shell-srd-queries.txt`): after run3 `PackageUser` is `[(1,75)]` — only SYSTEM (user 1); Administrator (user 2, SID `…-500`) has **zero** packages. WER/disassembly: `ShellHost.exe` `c0000409` (`ControlCenter.dll+0x123066`, `XamlApplication.cpp:143`) after 7×5 s `AddDependencyToProcessPackageGraph(L"Microsoft.UI.Xaml.CBS_8wekyb3d8bbwe")` retries; `Explorer.EXE` `c0000409` at `0xd7384` (`tray.cpp:737`) after querying `WindowsUdk.UI.Shell.TaskbarControllerExtension` / `com.microsoft.windows.extensions.xaml.taskbar` (declared in Client.CBS/Client.Core, unregistered for Administrator). AppXDeploymentServer events 856/857 report `FoundState=False` for 36 packages; launching Task Manager in run5 triggered real per-user registration of `Microsoft.UI.Xaml.CBS` (event 400 22:37:59Z `CallingProcess=Taskmgr.exe`; event 613 overall **244,140 ms**, `Check approval cost 187,235 ms`), and run7–run9 end with XAML.CBS + AugLoop.CBS for Administrator. Run6 showed State Repository Service hang (7022 22:56:54Z, WER ServiceHang 22:57:12Z). `Userinit`/`Shell` script injection attempts (run6–run8) produced no cmd/PowerShell process or `C:\wm-reg.log`; run7 Explorer still crashed; run9 (default shell restored) hit bugcheck **0xEF CRITICAL_PROCESS_DIED** (reset via `0xcf9` 00:17:04.898Z, minidump `010127-225843-01.dmp`) and a stuck Welcome after `svchost.exe_UserManager` `c0000005`. **No taskbar/Start/Win+R fix is claimed**; remaining path is registering Client.Core/Client.CBS/ShellExperienceHost/StartMenuExperienceHost for Administrator or using non-stripped 25H2 media. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2026-12-31-25h2-shell-phase3-findings.md`, `results/2026-12-31-25h2-shell-events.txt`, `results/2026-12-31-25h2-shell-run4-dialog.png` |
| **25H2 OOBE Phase 4: A2 `SystemSetupInProgress=0` fix boot-tested on fresh disk; OOBE still blocked by empty SAM hive (measured, 2027-01-01)** | Fresh `win25-oobe` preloaded from `/home/agent/.t3/tmp/win24/ltsc-25h2.img` at chunk 1 + `chunk0.bin` (win25-v2 untouched/read-only), SYSTEM hive edited offline with hivex: `Setup\SystemSetupInProgress=0`, `Setup\Status\ChildCompletion\setup.exe=3`, `oobe.exe=3`, keeping `OOBEInProgress=1`/`CmdLine=oobe\windeploy.exe` (SYSTEM sha256 `43a02396…6029051`). Boot: logo+spinner ~+1080 s, black+spinner, then **BSOD `0xC00002E3` STATUS_SAM_INIT_FAILURE at ~+1281 s** (reset `0xcf9` 01:24:35Z). Disk SAM is **8192 bytes with empty root**; `install.esd` and `install24.wim` (24H2 Home) SAM hives are also empty 8192 bytes — the ChildCompletion setup.exe bypass skips specialize, which is what initializes SAM. Borrowing win25-v2 SAM/SECURITY: without LOG1 → `BAD_SYSTEM_CONFIG_INFO` 0x74 at ~+1282 s; with LOG1 + base SYSTEM → hang at 8 processes/no LSASS (32+ min); with win25-v2 LSA boot key copied → same hang. win25-v2 run14 (step 3) hung at Welcome ~15 min then black desktop+cursor; Taskmgr launched but never painted, no PowerShell/cmd, no package registration. **No OOBE session or taskbar/Start fix claimed**; 24H2 not booted (static SAM check only). Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2027-01-01-25h2-oobe-phase4-findings.md`, `results/2027-01-01-25h2-oobe-fresh-sam-evidence.txt`, `results/2027-01-01-25h2-oobe-fresh-run1-bsod-sam-init-failure.png` |
| **25H2/24H2 fresh-disk setup Phase 5: specialize initializes SAM and reaches "Getting ready", then stalls in slow AppX pre-registration; 12 SystemApps fail 0x80070002 on both (measured, 2027-01-01)** | Fresh `win25-fresh` from `ltsc-25h2.img` with untouched WIM setup state (`SystemSetupInProgress=1`, empty SAM, no ChildCompletion/Skip keys; `win25-v2`/`win25-oobe` untouched): boot reaches `lsass.exe` at ~+1269 s (no 0xC00002E3), `Setup.exe`/`windeploy.exe` ~+1703 s, "Starting services" ~+3123 s, "Getting devices ready 66%" ~+4231 s, **"Getting ready" ~+4772 s**; stopped +8114 s still pre-registering. SAM now 65536 B with built-in accounts; `setupact.log` shows `Callback_Specialize` ran, `AppxSysprepSpecializeOnline` got **64 packages**, **12 failed `0x80070002`** (incl. Microsoft.UI.Xaml.CBS, Client.Core, Client.CBS, StartMenuExperienceHost, ShellExperienceHost, OOBE/CloudExperienceHost packages), 4+ succeeded slowly (~2.4–7 min each); StateRepository has 6 packages, all SYSTEM. Fresh non-stripped `win24-fresh` (`install24.wim` Home 24H2 applied over LTSC volume via ntfs-3g + wimlib): same stages ("Getting devices ready 100%" +4880 s, "Getting ready" +5422 s), **102 packages** to pre-register, **same 12 SystemApps failed 0x80070002** (not nano11 stripping), 7 succeeded by +9015 s run end; StateRepository 13 packages all SYSTEM; no user profile. **No OOBE/desktop/taskbar/Start reached; no fix claimed.** Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2027-01-01-25h2-oobe-phase5-findings.md`, `results/2027-01-01-25h2-fresh-run1-setupact.log`, `results/2027-01-01-24h2-fresh-run1-setupact.log` |
| **25H2/24H2 Phase 6: 12 pre-register 0x80070002 = SystemApps not in WindowsApps (benign); pre-register stall = StateRepository/camsvc timeouts; ServicesPipeTimeout=300000 did not fix 7022; hybrid OOBE reaches "Just a moment..." but no UI/user (measured, 2027-01-01)** | All 12 failing packages are `Windows\SystemApps` packages absent from `Program Files\WindowsApps`; complete payloads exist under `Windows\SystemApps` in `install24.wim` and nano11 (e.g. UI.Xaml.CBS manifest/blockmap/signature/resources.pri/dll); frameworks pre-register successfully later; same 12 fail fast once (633 Options=0x10000000 → 635 `0x80070002` ~0.1–1 s, no retry) on non-stripped 24H2. Pre-registration is slow not stuck: 24H2 successes 09:34:02/09:37:21/09:40:20/09:43:29/09:46:33/09:51:48/09:56:13 each follow a DCOM 10010 `Windows.Internal.CapabilityAccess.Management.CapabilityProvisioning` timeout by ~25–40 s (CapabilityAccessManager.dll/camsvc); State Repository Service SCM 7009/7000/7022 + camsvc/AppXSVC 7001 dependency failures (24H2 08:51/09:07Z; 25H2 05:38/05:58Z); estimate 25H2 ~3–6 h, 24H2 ~6–9 h. Fix test 1: `ServicesPipeTimeout=300000` on fresh `win25-fresh2` reached Getting ready +4700 s but still logged StateRepository 7044 11:39:12Z→7022 11:40:12Z, camsvc 7001 11:40:12Z, AppXSVC 7001 11:40:24/11:43:39/12:03:53Z; stopped +5679 s before pre-register. Fix test 2 hybrid (partial specialize → `SystemSetupInProgress=0` + `ChildCompletion setup.exe/oobe.exe=3`): `msoobe.exe`/“Just a moment...” started, OOBE wizard created pages and reached End page/utilman but no OOBE UI appeared for 40+ min; SAM still only built-in accounts (no defaultuser0/new user), StateRepository 7022 12:38:46Z persisted; no session/desktop/taskbar/Start. **No taskbar/Start fix claimed.** Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2027-01-01-25h2-oobe-phase6-findings.md`, `results/2027-01-01-25h2-p6-preregister-analysis.txt`, `results/2027-01-01-25h2-p6-hybrid-oobe-just-a-moment.png` |
| **25H2 Phase 7: long fresh-disk run launched (win25-long, 540 min, PID 3571650); speedup chain confirmed as camsvc/StateRepository timeouts (running, 2027-01-01)** | Fresh pristine `win25-long` preloaded from `ltsc-25h2.img` at chunk 1 + `chunk0.bin` (no SYSTEM/SOFTWARE edits; existing disks untouched) and launched detached at **13:21:01Z** with `--minutes 540 --parallel --bare-metal --no-hpet --cpus 2 --mem 2048 --port 4310 --cdp 9333 --out /tmp/opencode/nano11-long-run`; PIDs run-fat **3571650**, watcher 3571839, vga-monitor 3571840, monitor 3571841; log `/tmp/opencode/nano11-long-run/log.txt`. First samples: 13:21:25Z [+31s] running lit=9240 colours=131 instr=1204560763; 13:21:55Z [+61s] lit=9404; 13:22:25Z [+91s] lit=9335; keepalive mouse up=5/98 (boot logo+spinner). Offline speedup notes: DCOM 10010 `CapabilityProvisioning` = camsvc (`CapabilityAccessManager.dll`); 25H2 camsvc depends on StateRepository + CoreMessagingRegistrar; StateRepository logs SCM 7044 (>3 min, param2=3) then 7022 hung-on-starting → camsvc/AppXSVC 7001 and per-package 2–3 min DCOM timeout; ServicesPipeTimeout=300000 did not prevent 7044/7022. Next tests (on a fresh disk): decouple/disable camsvc or fix StateRepository startup. Run left running; no OOBE/taskbar result yet. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2027-01-01-25h2-p7-long-run.txt`, `results/2027-01-01-25h2-p7-speedup-notes.txt` |
| **25H2 Phase 7b: offline speedup disk `win25-fast` prepared (camsvc Start=4 primary; decoupled DependOnService variant) while long run active (running, 2027-01-01)** | Long run PID 3571650 on `win25-long` still active; port 4310/profile untouched. Pristine SYSTEM sha256 `1803f170…b944`; primary edit `HKLM\SYSTEM\ControlSet001\Services\camsvc\Start` REG_DWORD 2→4 (disabled), hive 9175040 B sha256 `29667c6c…7881a0`, read-back verified; applied temporarily to host `ltsc-25h2.img` (original saved `/tmp/opencode/p7b-host-SYSTEM.orig`, restore script prepared; `win25-long` unaffected). Secondary variant hive `/tmp/opencode/p7b-SYSTEM-camsvc-decoupled` sha256 `a4b58fc1…3a25c` removes `staterepository` from camsvc DependOnService, Start=2. Expected effect: fail-fast/skip per-package DCOM 10010 `CapabilityProvisioning` timeout (~2–3 min) during AppxSysprepSpecializeOnline. IdbDisk `win25-fast` preload deferred until long run releases profile/port (`/tmp/opencode/p7b-build-win25-fast.sh` ready; ~18 min); **no boot evidence claimed**. Evidence: `experiments/windows/nano11/FAT-MEDIA.md`, `results/2027-01-01-25h2-p7b-win25-fast-prep.txt` |

### Measurements

Development host, Chromium 159.0.8154.6, 256 MiB guest, Alpine, median of 3
fresh pages (`tests/bench/boot.mjs`, 20 000-iteration shell loop):

| Metric | JIT | Interpreter |
| --- | --- | --- |
| SDK boot (createKernel → running) | 129.9 ms | 130.3 ms |
| Page load → running (dev server) | 422 ms | 425 ms |
| Page load → running (production preview) | 327 ms | — |
| 20 000 shell loop iterations | 1612 ms | 2398 ms |
| Throughput | 12 405 iter/s | 8 341 iter/s |
| SMP 2-CPU boot (SMP kernel, worker) | 155 ms | — |
| 2× 20k shell loops, 1 CPU serial | 3064 ms | — |
| 2× 20k shell loops, 2 CPUs parallel | 2263 ms | 1.35× (68% of ideal) |
| v64 x86_64 spike: emulator start → login | 52.2–52.4 s | — |
| v64 x86_64 spike: 20k shell loop | 1.84–1.86 s | — |
| v64 SDK: Alpine x86_64 boot | 62.9–77.0 s | — |
| v64 SDK: `exec("uname", ["-m"])` | 0.41–0.86 s | — |
| v64 x86_64 SDK: boot → serial shell | 69.1–77.0 s (shared host, four runs) | — |
| v64 x86_64 SDK: `exec(uname -m)` / arithmetic | 0.43–0.86 s / 0.10–0.26 s | — |
| v64 demo page `/v64.html`: boot → running | 64.1 s SDK / 64.5 s page (latest committed gate, 2026-11-29T20:16Z, refreshed at `10c309c`; earlier 70.7 s and 77.6–90.8 s gates) | — |
| v64 demo page: whole-ISO verification boot (`?verifyiso=1`) | 95.1 s page → running; 0.62 s ISO fetch+hash; 0.13 s small artifacts | — |
| v64 demo page: small-artifact verification (BIOS path / UEFI path) | 67.2–94.9 ms / 133.9–151.3 ms (wasm + plugin + 2 firmware files; includes fetch) | — |
| v64 demo page: `exec(uname -m)` / arithmetic / UI serial form | 0.37 s / 0.13 s / 0.12 s | — |
| v64 demo page: ISO Range stream (default) | 656 `206`, 0 `200`, 51.6 MiB | — |
| v64 networked boot (e1000 + Wisp, Alpine): boot → serial shell | 54.6–54.7 s SDK / 54.7–54.8 s page → running (2026-11-29, two runs) | — |
| v64 guest DHCP / route / DNS | lease `192.168.86.100` from `192.168.86.1`; default route `0156A8C0`; `nameserver 192.168.86.1` | — |
| v64 guest HTTP through Wisp (`wget http://example.com`) | exit 0, 278–371 ms, `Example Domain`, 577-byte body | — |
| v64 Debian 13 netinst: emulator → first serial byte | 17.7–20.2 s | — |
| v64 Debian 13 netinst: emulator → installer language screen | 76.6–78.9 s (four runs; latest 76.9 s) | — |

Guest OpenGL (Debian 13.7, Mesa 25.0.7, Chromium 159 + SwiftShader WebGL2,
fresh page, `pnpm test:gl`, 2026-11-28):

| Stage | Time |
| --- | ---: |
| Page load → machine `running` (512 MiB Debian) | 0.90 s |
| `apt-get update` + install `mesa-utils libegl-mesa0 libgles2` | 73.1 s (72–76 s) |
| `eglinfo -B -p surfaceless` | 0.51 s |
| Renderer load (virgl.wasm + WebGL2 context) | 0.07–0.16 s |
| Whole optional gate | 1.3 min |

Renderer: guest `virgl (ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device
(Sub...); host `virglrenderer (wasm) on WebGL 2.0 (OpenGL ES 3.0 Chromium)`.
No throughput claim: the page's WebGL2 is software here.

Display presentation, `glimmer` at 640×480, 600 frames per path, Chromium 159
with SwiftShader (`pnpm bench:display`, six runs on 2026-11-28). Median is CPU
work inside one frame. Software adapter: these are not GPU-throughput numbers.

| Path | Median of six run medians | Range | maxChannelDiff |
| --- | ---: | ---: | ---: |
| 2D, allocating `machine.frame()` each frame | 1.190 | 1.160–1.415 | 0 |
| 2D, reusing `frame(out)` (app default) | 0.823 | 0.800–0.980 | 0 |
| WebGPU page canvas (`frameView` + `writeTexture` + draw) | **0.808** | 0.630–1.245 | 0 |
| WebGPU offscreen target (no swapchain) | 0.748 | 0.665–0.890 | 0 |

WebGPU removes the allocation and swizzle and is ~32% faster than the
allocating 2D path. Against the buffer-reusing 2D path it is within run-to-run
noise on SwiftShader (the page-canvas swapchain dominates); one run reproduced
the research's 0.63 ms but the median is 0.81 ms. See
`docs/webgpu-display.md` and
`bench/results/2026-11-28T12-32-20Z-display-webgpu.json`.

Rectangle damage tracking (2026-11-29, same host and flags, three 600-frame runs,
all frames byte-checked with `maxChannelDiff 0` and the accumulated source
texture byte-identical to the last frame):

| Scenario | Median | Pixels uploaded | Uploads |
| --- | ---: | ---: | ---: |
| `glimmer`, damage tracking | 1.100–1.730 ms | **1.6%** | 237–244 partial, 356–363 skipped |
| `glimmer`, forced full upload | 1.860–2.000 ms | 100% | 0 partial, 0 skipped |
| 64×64 block moving 3 px, partial | 1.720–2.075 ms | **1.6%** (19.5 KiB/frame) | 599 partial / 600 |
| 64×64 block moving 3 px, forced full | 1.735–1.880 ms | 100% (1200 KiB/frame) | 0 partial |

The tracker compares two full framebuffers in JavaScript each present (the
guest exposes no dirty region): 0.49–0.51 ms at 640×480 here. A scene that
changes 1.6% of its pixels is therefore break-even to ~15% slower — the
whole-frame `writeTexture` copy is already cheap in software — while a mostly
static guest skips ~60% of uploads and is 1.1–1.8× faster. Runs:
`bench/results/2026-11-29T10-3*-display-webgpu.json`,
`...10-42-22Z-display-webgpu.json`; see `docs/webgpu-display.md`.

Persistent-disk snapshots, 128 MiB Alpine guest with the data disk attached
(Playwright, Chromium 159, this host): the SDK encoded 19.5–19.8 MB in
22–83 ms across runs; the demo's UI suspend encoded 19.8–20.1 MB in 27–184 ms
across runs (the time includes `snapshotSeal()` and its IndexedDB commit, and
varies with host load). A restore with the retained
`CowDisk` resumed in session and read the pre-snapshot file. After a
post-snapshot write and guest `sync`, reopening the store was refused with:
`snapshot: disk wdb (kwdisk:kwdata-v1) was written after the snapshot
(generation 2, the snapshot has 1)`. Reload resume succeeded when the page
deferred its automatic boot; a boot or another writer advances the generation
and the same check then refuses the snapshot.

Compressed snapshots, 128 MiB guest, base shell and Alpine 3.24, Node 24.22.2
on this host, three warm runs each (ADR-0009):

| Guest | Raw `snapshotBytes()` | gzip container | Ratio | gzip encode | decode | restore from compressed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Base shell | 16.06–16.19 MB | 2.95 MB | 18.3% | 278–302 ms | 107–278 ms | 175–189 ms |
| Alpine 3.24 | 18.94–19.01 MB | 3.94–3.95 MB | 20.7–20.8% | 284–326 ms | 99–136 ms | 174–211 ms |

A fresh process' first gzip call took 672 ms (lazy initialization); raw
encoding itself was 39–91 ms. The container round-trips to the exact raw
bytes. Reproduce with `pnpm bench:snapshot` / `pnpm bench:snapshot:alpine`
(reports in `bench/results/`). In Chromium the demo's durable base-shell
suspend (64 MiB guest) went from 15,337,340 raw bytes to 2,939,612 stored
bytes in 245 ms, and the persistent Alpine 128 MiB UI suspend stored
3,975,917 bytes in 336 ms; both reload resumes worked. Compression is
CPU-bound and non-streaming: the encoder holds the raw and compressed buffers
together, and the decoder needs the full container and allocates the raw
snapshot.

Chunked durable snapshots, 128 MiB Alpine guest, Node 24.22.2 and Chromium
159 on this host (`pnpm bench:chunks`, `tests/browser/boot.spec.ts`):

| Case | Raw | Container | Chunks @ 4 MiB | Split | Join |
| --- | ---: | ---: | ---: | ---: | ---: |
| Alpine idle, 3 warm Node runs | 18.94–19.07 MB | 3.95–3.97 MB | 1 | 13.3–16.9 ms | 6.9–8.0 ms |
| Alpine + 6 MiB incompressible `/tmp`, 1 Node run | 25.50 MB | 10.20 MB | 3 | 21.4 ms | 21.0 ms |

The idle container is smaller than the default 4 MiB chunk, so it produces
one chunk; the 6 MiB fill (or `?chunkKiB=`) produces several. Chromium, same
128 MiB Alpine + 6 MiB fill, default chunks: 10,350,404 stored bytes, 3
chunks, split 22.2 ms, IndexedDB write + verify 113.8 ms in 7 transactions;
reload resume read 57.7 ms, joined in 24.9 ms in 1 read transaction, and the
6 MiB file was present. Base shell 64 MiB at `?chunkKiB=256`: 2.93 MB, 12
chunks, split 6.1 ms, write 132.3 ms in 16 transactions, read 87.4 ms, join
9.0 ms. A deleted chunk 2 was refused with
`snapshot: chunk 2 is missing from IndexedDB (key "latest:chunk:2")`, and a
seeded legacy `{ bytes }` record resumed unchanged. Chunking bounds each
record but does not reduce encoder peak memory: the whole raw encoding and
container are still built in memory, and a missing chunk invalidates the
snapshot (ADR-0009).

JIT gives 1.49× on the single-CPU workload. Two guest CPUs run two shell loops
1.35× faster than one CPU runs them serially; this is a process-level
parallel workload, not a linear CPU benchmark. The 2-CPU single-thread loop
takes 1777 ms, i.e. SMP boots and worker transport have a cost. These numbers
are workload- and host-specific; both harnesses verify computed results and
fail otherwise.

### Wine smoke gate (measured 2026-11-28, Node, Debian 13 aarch64)

`pnpm test:wine` boots `debian.erofs` (sha256 `18e863fd…22db30d`) with 4096
MiB, host networking and a 4 GiB data disk, installs Wine, creates prefixes,
runs five `cmd /c echo` invocations per phase, then reboots on the same disk.
It asserts every expected output and exits non-zero otherwise. Evidence:
`experiments/wine/results/2026-11-28T14-09-17Z-wine-smoke.json`; method and
caveats in `experiments/wine/README.md`.

| Phase | Packages | Install | Prefix | `cmd /c echo` (5 runs) |
| --- | --- | ---: | ---: | --- |
| Native aarch64 | `wine`/`wine64`/`libwine` 10.0~repack-6 | 127.9 s (+19.0 s update) | 27.2 s, 543 MiB | `ARM-42` 5/5; 496–525 ms, median 506 ms |
| x86-64 under Box64 | `wine64:amd64`, `libwine:amd64` 10.0~repack-6; `box64` 0.3.4+dfsg-1 | 223.7 s (+28.4 s update) | 154.5 s, 772 MiB | `X64-42` 5/5; 6.7 s then 41.7–44.7 s, median 42.3 s |

Native Wine works in the Unkernel Debian guest: `wine-10.0`, exit 0, prefix
created, `ARM-42` every time. The 64-bit x86 path also works: the x86-64
`wine64` ELF runs under Box64 and `X64-42` is correct. Median 42.3 s is under
the research's 120 s stop threshold but 83.7× native, so process startup is
the cost to attack before graphics. An ad-hoc probe kept `wineserver64 -p0`
and its `services.exe`/`plugplay.exe`/`svchost.exe`/`winedevice.exe` alive;
invocations still took 38–41 s, so this is per-x86-64-client cost, not just
wineserver startup.

Both phases warn `failed to open …syswow64\rundll32.exe: c0000135` because
Debian trixie has no arm64 `wine32`; the prefixes are 64-bit-only. Installing
`wine64:amd64` replaces the arm64 `wine64` loader (Multi-Arch: foreign); Phase
A is measured before that and the harness verifies the loader's ELF machine
bytes. Persistence is real: after `sync` + poweroff, the second boot takes
413 ms, `/data/distros/debian` (upper/work, 3.0 GiB) is intact, `wine`,
`wine64:amd64`, both `libwine` architectures and `box64` are still installed,
and `X64-42` still runs in 39.0 s. The native prefix directory is also on the
data disk, but was not re-run after the reboot because the amd64 package
replaced the arm64 loader.

Not measured: D3D/GL, audio, input, 32-bit Windows programs, Steam. The run
used `display: false` and no guest GPU. The FEX/Hangover gate below supersedes
Box64 as the preferred x86-64 startup path; the next graphics gate is a
byte-checked wined3d D3D9 sample through Unkernel guest GL. D3D11/DXVK remain
blocked on Vulkan 1.3.

### FEX/Hangover gate (passed 2026-11-28, 8 GiB disk)

`pnpm test:fex --fresh --disk 8` installs the pinned Hangover 11.16
`debian13_trixie_arm64` release (293,099,520 bytes, sha256 `b5493f59…e861a`;
`hangover-wine` 2.4 GiB plus ARM64EC/FEX libs) on the Debian 13 aarch64 guest.
The first prefix attempt on the earlier 4 GiB disk filled it and page-faulted;
with 8 GiB, `wineboot -u` completes in 95.1 s (prefix 2.5 GiB, disk 2.7 GiB
used).

Measured five runs each: native arm64 `ARM-42` median **36 ms** (35–64 ms);
x86-64 `X64-42` under `libarm64ecfex.dll` median **66 ms** (60–81 ms, 1.8×
native). `WINEDEBUG=+loaddll` shows `starting FEX (Hangover 11.16) based
libarm64ecfex.dll`; the output is correct. Against Box64's 42.3 s median this is
**~641× faster** for startup. Reboot on the same disk keeps the packages and
runs `ARM-42` in 3.4 s / `X64-42` in 121 ms.

This is a 3 KiB console PE: no GUI, D3D, audio, input, 32-bit PE or real
application. Prefix/install costs remain (95 s / 338 s), and the guest needs an
8 GiB disk. Evidence: `experiments/fex/results/2026-11-28T15-00-06Z-fex-hangover.json`,
`experiments/fex/README.md`, ADR-0005.

### 32-bit Windows gate (passed via Box64; FEX blocked, 2026-11-28)

`pnpm test:wine32 --fresh --disk 8` adds a 3 KiB i386 PE (`PE machine 0x014c`)
to the Hangover 11.16 gate. The first run installed the same 293 MB tarball in
322.7 s, created the prefix in 94.4 s (2.5 GiB, disk 2.7 GiB of 8 GiB) and
measured: native `ARM-42` median **38 ms** (36–41), x86-64 `X64-42` median
**62 ms** (61–80), and i386 `X86-32` median **634 ms** (625–658) — 5/5, exit 0,
**16.7× native**. A second `--reuse` run reproduced 38 / 62 / 634 ms. The
fixture prints `X86-32`; reboot on the same disk ran it in 1283 ms.

`WINEDEBUG=+loaddll` shows `wowbox64.dll` and the `WowBox64 arm64 v0.4.4`
banner for the 32-bit fixture. **The 32-bit FEX path was selected with
Hangover's documented switch**, not a registry edit:
`HODLL=libwow64fex.dll` loads `libwow64fex.dll`, prints `starting FEX
(Hangover 11.16) based libwow64fex.dll`, and then dies with `Unhandled
exception code c0000005` at `0x7bdee673`, exit 5. The earlier registry-only
test did not select it; the HODLL result is the authoritative one. The prefix's
`Wow64\x86` value (`xtajit.dll`) is recorded only as a control. The optional
`pnpm probe:wine32-fex-swap` reproduces the crash by substitution and restores
the DLL, hash-verified.

So 32-bit Windows startup under Hangover is measured and fast via Box64, but
this release's 32-bit FEX path is unusable; do not claim it. No GUI, D3D,
audio, installer or real application was exercised. Evidence:
`experiments/wine32/results/2026-11-28T15-23-43Z-wine32.json`,
`...15-25-33Z-fex-swap.json`, `experiments/wine32/README.md`.

### D3D9 under wined3d (passed 2026-11-28, llvmpipe — not virgl)

`pnpm test:d3d9 --fresh --disk 8` adds a 60 KiB x86-64 PE (`PE machine
0x8664`, sha256 `151e9129…ae3ab8`) to the Hangover 11.16 gate. It creates an
`IDirect3D9` object and a `D3DDEVTYPE_HAL` device on a 64×64 window, clears to
`RGB(0,0,64)`, draws one fixed-function triangle, calls `Present`, then reads
the backbuffer with `GetRenderTargetData` + `LockRect`.

Measured: `wine-11.16 (Hangover)`; the four debs installed in 381.6 s and
`wineboot -u` took 94.5 s (2.5 GiB prefix, 5.2 GiB of 8 GiB used). Xvfb + Mesa
installed in 45.1 s. Under Xvfb `:99`, `glxinfo -B` reports
`llvmpipe (LLVM 19.1.7, 128 bits)` and OpenGL
`4.5 (Compatibility Profile) Mesa 25.0.7-2+deb13u1`, `Accelerated: no`.
wined3d created the device, `Present` returned `S_OK`, and three runs
(5198 / 5342 / 5435 ms, median **5342 ms**) each read back inside
`RGB(191,32,32)` and outside `RGB(0,0,64)` — the exact clear colour — with
4096/4096 non-zero pixels, pitch 256 and identical `fnv1a32=7a1f26c5`.
`WINEDEBUG=+d3d9,+d3d` shows the wined3d GL context create/delete; the adapter
identifier is wined3d's `NVIDIA GeForce GTX 470`.

**This is llvmpipe, not virgl.** The Node harness has no browser WebGL2, so
Unkernel's virglrenderer host is absent; an explicit
`GALLIUM_DRIVER=virpipe glxinfo -B` aborts with `lost connection to rendering
server on 8 read -1 22`. D3D9 over virgl/WebGL2, hardware acceleration,
D3D11/DXVK, multiple frames, shaders/textures and real applications remain
unmeasured. Evidence: `experiments/d3d9/results/2026-11-28T15-48-41Z-d3d9.json`,
`docs/d3d9.md`, `experiments/d3d9/README.md`.


### Android aarch64 userspace binaries (verified 2026-11-30; userspace only)

`pnpm test:android-userspace` stages the official Termux bootstrap
(`bootstrap-2026.11.29-r1+apt.android-7`, 33,095,803 bytes, sha256
`a8f258ab…5be1`) plus Termux `aosp-libs` 9.0.0-r76-5 (Android 9 bionic
`linker64`, `libc.so`, `libm.so`, `libdl.so`) and `aosp-utils` (`toybox`,
`mksh`) into the gitignored `experiments/android-arm64/.cache/`. It mounts the
prefix read-only at the hard-coded Termux path
`/data/data/com.termux/files/usr` and the AOSP tree at `/system`, then boots
the **Unkernel base shell** (`Linux 7.3.4+ #61333373f687 … aarch64`, 256 MiB,
1 CPU). The bundle is 43 MB on the host; only scripts and JSON are committed.

Measured: Termux `bash -c 'echo ANDROID-$((6*7))'` → `ANDROID-42`, exit 0;
`bash -c 'exit 7'` → exit 7; stdout/stderr split correctly; pipeline + `sleep`
+ signal trap + background `wait` work; `coreutils --version` → GNU coreutils
9.12; `dpkg --print-architecture` → `aarch64`; AOSP `toybox echo TOYBOX-42` →
`TOYBOX-42`; `toybox uname -a` → `Linux … aarch64`; AOSP `mksh` → `MKSH-44`;
`toybox dmesg` reads the real guest log. Host `readelf` shows every tested
binary is `e_machine 183` with `PT_INTERP /system/bin/linker64` and bionic
`libc.so`/`libdl.so` in `DT_NEEDED`; the loader is Android 9 bionic, not
glibc. Whole gate **2.1–2.8 s** (boot 136–251 ms; mounts + commands 2.0–2.6 s
across two runs; first-time 9p reads: `bash` 153–382 ms, `coreutils` 323–957 ms).

The Android 9 `linker64` refuses to be invoked directly: `linker64 PROGRAM`
and `linker64 --list PROGRAM` print `This is /system/bin/linker64, the helper
program for dynamic executables.` and exit 0 by design (its
`linker_main.cpp` compares `AT_ENTRY` with `_start`). Execution works by
running the binary itself, so the kernel loads `/system/bin/linker64` through
`PT_INTERP`. A newer bionic loader's direct-invocation mode was not tested.

Android **services** are absent, which is the boundary: `toybox setprop` exits
1 with `libc: Using old property service protocol ("ro.property_service.version"
is not set)` and `failed to set property`; `toybox start` fails the same way;
Termux `am` exits 127 because `/system/bin/app_process` does not exist; no
binder, ashmem, SELinux policy, init, logd, servicemanager, zygote/ART,
SurfaceFlinger, package manager, APK install, GPU or audio stack. No bionic
syscall failure appeared in the guest console. This is **Android userspace
binary compatibility**, not an Android OS; a full system image, Android
desktop, APK support or app compatibility is not claimed. Details:
`docs/research/android-arm64.md`, evidence
`experiments/android-arm64/results/latest.json`.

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

Limits: one guest CPU in the Linux lab, text-mode VGA only, read-only live
ISO, no audio or PTY, and no Linux graphical desktop; snapshots use v64's
single-buffer state with the limits in ADR-0018. The Windows path reaches a stripped tiny10 Explorer desktop
(no Start/search, no activation); no Windows gaming or DOS claim.
Networking is opt-in (`network: "wisp"` + `wispUrl`): an e1000 and v64's Wisp
adapter give the guest `192.168.86.100/24` and public TCP egress only; there is
no inbound, UDP or IPv6, and DNS is answered by the browser's DoH. It is not
yet behind the shared `Machine` contract. See `packages/v64/README.md`,
`docs/research/v64-spike.md` and `experiments/v64/README.md`.

### v64 guest networking over Wisp (verified 2026-11-29)

`V64BootSpec.network: "wisp"` + `wispUrl` replaces the hard-coded
`net_device: {type:"none"}` with an Intel 82540EM (`e1000`) plugin and
`relay_url`, which makes v64 instantiate its Wisp network adapter. The plugin
(`build/v86-e1000.js`, 29 319 bytes, sha256 `50d50c0b…bbdc4`) is now built by
`pnpm setup:v64` and verified/staged like the display adapter. The default
spec still attaches no NIC.

Measured by `pnpm test:v64-network` (its own `wisp-js-server` on an isolated
loopback port; headless Chromium 159.0.8154.6):

- boot with the NIC: **54.6–54.7 s** SDK start → serial shell;
- guest PCI: vendor/device `0x8086 0x100e`, driver `/sys/bus/pci/drivers/e1000`;
- `udhcpc -i eth0` (after `ip link set eth0 up`, because the Alpine live ISO
  does not run a DHCP client by default): `lease of 192.168.86.100 obtained
  from 192.168.86.1`, exit 0;
- `ip -4 addr show eth0`: `192.168.86.100/24`;
- `/proc/net/route`: `eth0 00000000 0156A8C0 …`; `ip route`: `default via
  192.168.86.1 dev eth0`;
- `/etc/resolv.conf`: `nameserver 192.168.86.1`;
- `wget -T 30 -O - http://example.com`: exit 0 in **278–371 ms**, `Example Domain`.

Evidence: `packages/v64/results/network.json`, `network-serial.txt`,
`network-canvas.png`, `network-page.png`; the lab gate writes
`apps/web/v64-results/network.json`. The `/v64.html` and `/windows.html` pages
take `?net=wisp&wisp=<relay>` and expose the same settings in their options.

Honest limits: public egress only. `wisp-js-server` defaults to blocking
loopback/private destinations; `-L NONE` in the test command only disables its
logging. There is no inbound/UDP/IPv6 path, the relay is a runtime dependency,
the guest address is fixed by v64, and DNS resolution uses the page's DoH
clients rather than the relay.

Windows OOBE probes (2026-11-29): the installed Windows 10 LTSC 2021
`IdbDisk` booted with the same e1000 + Wisp path and reached the OOBE
"Why did my PC restart?" network page. PnP enumerated
`PCI\VEN_8086&DEV_100E&SUBSYS_001E8086&REV_02` as "Ethernet Controller", but
the image's driver store had no e1000 package and `ipconfig /all` still showed
no adapter. Follow-up with `bootOrder: "hd"` and a driver CD
(`experiments/windows/driver/`) installed Intel PRO/1000 8.3.15.0 from the
Microsoft Update Catalog as `oem2.inf`: `ipconfig` shows
`192.168.86.100/24`, gateway/DNS `192.168.86.1`, and `curl http://example.com`
returns the real page through the relay. OOBE advanced past the update page and
then looped back to the region page with `LocalUser Plugin` failures. On
2026-11-30 (`experiments/windows/oobe/`) the same disk booted HD-first with a
tool CD; a local administrator `wm` plus the OOBE-skip registry let one more
OOBE update pass finish, and the wm password reached an **Explorer desktop**
(`whoami` = `desktop-8ao4eh5\wm`, `query session` = `console wm 1 Active`,
`explorer.exe`/`dwm.exe` running, NIC/HTTP still working). This is a desktop
claim for the stripped tiny10 image only: Start/search do not open and no
activation, update completion or post-logon reboot is claimed.

Windows 2-vCPU probe (2026-11-30, `experiments/windows/smp/`): two runs on the
same installed disk (q35 + ACPI, 2048 MiB, HD-first, e1000 + Wisp, evidence CD,
`persisted()` held true, no reinstall).

- **Without the JIT** (`?cpus=2`): both emulated CPUs ran — APIC ids 0 and 1,
  `runnable`, 13.33 B / 8.13 B retired instructions and tens of thousands of
  IPIs — and the guest moved through logo, spinner and black-with-spinner
  phases with **no BSOD, reset or emulator error**, but no sign-in appeared in
  **62.6 min**. v64 ran 2+ cores cooperatively through the interpreter
  (`experimental_smp_jit` unset, `parallel` not requested).
- **With the multicore JIT** (`?cpus=2&smpjit=1`): the page and emulator
  carried it — `windowsLab.options.smpJit=true` and
  `get_jit_info().ir.enabled=1` on two cooperative cores — and the lock screen
  rendered at **6.4–7.1 min**, the `wm` sign-in tile at 8.6 min, *Welcome* at
  10.9 min and the **Explorer desktop at 16.3 min**, with no BSOD or emulator
  error. In the `wm` console `echo %NUMBER_OF_PROCESSORS%` printed **2**,
  `wmic cpu` reported **2 cores / 2 logical processors**, `ipconfig` showed the
  e1000 at `192.168.86.100/24` with gateway `192.168.86.1`, and
  `curl http://example.com` returned the real page through Wisp. That is ~1.3×
  the 1-CPU JIT desktop (~12 min). Task Manager opened only in its “few
  details” view (“There are no running apps”); its full Performance tab could
  not be reached through the PS/2 keyboard, so the CPU count rests on the
  guest's own `echo`/`wmic` output and the emulator diagnostics.
  `D:\smp.cmd` also cannot write `C:\wm-smp.txt` from the non-elevated `wm`
  token, so its one-file upload did not run.

So a 2-vCPU Windows desktop **is measured with the opt-in multicore JIT**; it
is one profile and one run, upstream still calls the JIT experimental, and
`parallel: true` vCPU workers are not measured. Evidence:
`experiments/windows/smp/results/2026-11-30T02-27-48Z-win-smp-jit-2cpu.json`
(JIT) and `.../2026-11-30T01-21-26Z-win-smp-2cpu.json` (interpreted).

Evidence:
`experiments/windows/media/results/2026-11-29T18-52-00Z-win-final-firstboot.json`,
`experiments/windows/driver/results/2026-11-29T20-26-00Z-win-e1000-oobe.json`,
`experiments/windows/oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json`.
The Alpine gate remains the reproducible v64+Wisp proof in CI.

### v64 second x86 guest: Debian 13 installer screen (verified 2026-11-29)

The x86 path is no longer Alpine-only. `pnpm test:v64-debian` boots the official
Debian 13 (trixie) **netinst** ISO (`debian-13.8.0-amd64-netinst.iso`,
794 820 608 bytes, sha256 `3770c7a5…a857931e`) with SeaBIOS, i440fx, one CPU and
1024 MiB, edits the ISOLINUX entry with **Tab** to append
`console=ttyS0,115200n8`, and waits for the installer's own debconf language
screen on serial. It is installer-**screen** compatibility: no disk is attached,
nothing is partitioned, downloaded or installed, and no desktop is claimed.

`pnpm setup:v64-debian` (`scripts/fetch-v64-debian.mjs`) streams the ISO into
the gitignored `experiments/v64/.cache/debian/`, checks the pinned digest from
the mirror's `SHA256SUMS`, deletes partial or mismatched downloads, refuses to
start below 5 GB free space and reuses a verified cache on rerun. The harness
server gained an optional `/image/debian.iso` route and the page
`?iso=debian&login=0`; the Alpine routes are unchanged.

Latest gate (`packages/v64/results/debian.json`, Chromium 159, shared host):
emulator → first serial byte **17.7–20.2 s**, emulator → installer language
screen **76.6–78.9 s** across four runs (latest 76.9 s), page → emulator
0.12–0.13 s, 1 613 serial chars, 1 460 HTTP `206` and 0 whole-file ISO fetches
(90 144 768 bytes served). The first Tab attempt at 8.0 s was too early; the
one at 14.2 s booted. Exact serial evidence:

```text
Starting system log daemon: syslogd, klogd.
Framebuffer not available; disabling graphical frontend
[!!] Select a language
Choose the language to be used for the installation process. The
selected language will also be the default language for the installed
system.
Language:
English
<Go Back>
<Tab> moves; <Space> selects; <Enter> activates buttons
```

The VGA boot menu (`results/debian-boot-menu.png`, 640×480, "Debian GNU/Linux
installer menu (BIOS mode)") is captured before the edit; the VGA canvas at the
marker is blank because debconf renders on ttyS0, and is recorded as such.
Honest limits: only the default `Graphical install` entry with the serial
argument was exercised (the shell logs "Framebuffer not available; disabling
graphical frontend" and d-i uses the text frontend); the `install`/`expert`
entries, the graphical frontend, network, package fetch, installation and first
boot are unmeasured. The ISO is gitignored and never committed.

### v64 TPM 2.0 and Secure Boot (TPM verified on BIOS and UEFI; SB wired)

`V64BootSpec.tpm: true` attaches v64's TPM 2.0 (libtpms 0.10.2 in WebAssembly)
behind the CRB at `0xFED40000`; it requires `acpi: true`. `pnpm setup:v64`
now builds `build/v86-tpm.js` with the pinned Closure Compiler and copies
`bios/libtpms.wasm`, and `-- --tpm` also fetches Alpine 3.24's standard/LTS
ISO (the virt kernel is built with `CONFIG_TCG_TPM` unset). The proof
(`pnpm test:v64-tpm`) booted the LTS image on 2026-11-29 with SeaBIOS,
i440FX, 1 CPU and 512 MiB in **117.4 s** (106.3–228.9 s over three boots on
the shared host) and read the guest's own device:
`/dev/tpm0`, driver `tpm_crb`, `tpm_version_major` 2, HID `MSFT0101`,
`tpm-rng-0`, a valid `TPM2_GetRandom` response, a 992-byte firmware event log
and a SHA-256 PCR 0. Evidence: `packages/v64/results/tpm.json`.

`pnpm test:v64-tpm-uefi` is the same proof on OVMF (q35 + ACPI, synchronous
ISO). After `feat/v64-uefi` removed the async-CD deadlock it passes: shell in
**102.6 s**, driver `tpm_crb`, version 2, `MSFT0101`, `tpm-rng-0`, a valid
GetRandom and a **2837-byte** firmware event log (PCR 0 recorded in the same
JSON). The q35 stall described in `docs/research/nano11-boot.md` is about
Windows media (and was later tied to the asynchronous CD, not q35), not this
Alpine boot.

Limits: the TPM's permanent state is in memory (no state image, persistence,
PPI or attestation). `V64BootSpec.secureBoot: true` selects
OVMF's Secure Boot+SMM build with Microsoft's keys on UEFI/q35; the assets are
staged and validated by the setup script, but no signed ESP or Windows image
is committed, so **Secure Boot enforcement is not gated here** and must not be
reported as a working compatibility claim.

### v64 browser lab `/v64.html` (verified)

`apps/web/v64.html` exposes the x86-64 SDK as a separate page alongside the
aarch64 demo. It loads the pinned `/v64/build/libv86.js` before importing
`V64Machine`, boots the verified Alpine ISO from `/v64/alpine.iso` at 512 MiB
with one CPU and a 1024×768 canvas, and shows boot state, the serial console/log,
a serial command form, PS/2 keyboard forwarding and a restart button. Errors are
explicit; missing local assets tell the user to run `pnpm setup:v64` and
`pnpm setup:v64-demo`. `window.machine` is set only once the SDK reaches
`running`.

`pnpm setup:v64-demo` hard-links/copies the pinned v64 build, BIOS and ISO from
`experiments/v64/.cache/` into the gitignored `apps/web/public/v64/` and writes a
manifest with the pinned commit and ISO SHA-256. Vite’s dev server (sirv) was
verified to answer `Range: bytes=0-4095` with `206 Partial Content` and exactly
4096 bytes, so no custom Range middleware was needed. The gate recorded 656
`206` responses, 0 whole-file `200` body responses and 51 628 032 bytes streamed.

Latest `pnpm test:v64-demo` evidence (`apps/web/v64-results/demo.json`,
2026-11-29T20:16Z, refreshed at `10c309c`): the main boot reached `running` in
64.5 s (SDK 64.1 s); earlier passing gates measured 70.7–90.8 s on the same
shared host, so treat this as load-dependent. `uname -m` = `x86_64`,
`echo X86-$((6*7))` = `X86-42`, serial-form `echo UI-$((6*7))` = `UI-42`, a live
1024×768 canvas with lit pixels, and PS/2 keyboard forwarding proven against
the guest’s `/dev/input/event0` for A, 1, Enter, Backspace, Left and Escape
(Linux keycodes 30, 2, 28, 14, 105, 1). Evidence:
`apps/web/v64-results/`.

The same gate now hashes every small artifact the selected firmware path uses
before v64 starts: 76.6–94.9 ms for wasm + the display plugin + SeaBIOS + VGA
BIOS, 133.9 ms for wasm + plugin + OVMF code/vars. A corrupted `seabios.bin`
fixture fails in 0.4 s with `SeaBIOS: SHA-256 mismatch`, before any guest code
runs. The default ISO path is still streamed with Range requests and is reported
as `recordedOnly`; `?verifyiso=1` downloads and hashes all 69 206 016 bytes in
0.62 s and boots the verified buffer (95.1 s page → running in that run; the
committed default-streaming gate at `10c309c` is 64.5 s, and older runs were
83.3–90.8 s; shared-host boot variance dominates the 0.62 s hash).

The page is not a desktop. Its default boot is one CPU, text VGA and a read-only
live ISO with no disk; additional query options exist for the lab experiments
(`?disk=<MiB>&backend=idb|memory`, `?machine=q35`, `?acpi=1`, `?uefi=1`,
`?cpus=<1-8>`, `?net=wisp&wisp=<relay>`), and only the 64 MiB disk + ACPI
Alpine test is gated (its name mentions OVMF, but see the limitation below).
There is no network by default (the opt-in e1000 + Wisp path is gated) and no
audio, USB, TPM control, PTY, GUI or Windows/DOS claim on this page (snapshots
are SDK-only, not wired into this page);
the Windows lab is `/windows.html`. The keyboard map is physical
PS/2 set-1 for the emulated US layout; the gate proves delivery to the guest
kernel, not VGA text readback without OCR.

### Windows ISO lab `/windows.html` (installed image, NIC and desktop measured)

End-to-end recipe (media rebuild, EnterpriseS answer file, persistent disk, NIC
driver CD, local account/OOBE): [`docs/windows-install.md`](docs/windows-install.md).

`apps/web/windows.html` is now a real lab page alongside `/v64.html`, not a
bare debug view. It boots installer media staged by the user through
`V64Machine`, with the same topbar, state pill, boot strip, VGA canvas, serial
console, status bar and error panel as the x86-64 lab. Boot options (ISO URL,
SeaBIOS/OVMF, 1–2 CPUs, memory, disk size, memory/IndexedDB storage, disk name,
i440fx/q35, network, Wisp relay, CD/disk boot order) are read from the query
string; `apply and restart` rewrites it with
`history.replaceState` and reboots. UEFI defaults to q35 + ACPI; i440fx is
supported because the SDK enables v64's required `qemu_compatible`. The page passes all
artifact URLs, including the OVMF Secure Boot and TPM 2.0 files, but does not
offer Secure Boot/TPM controls.

The ISO URL is checked with HEAD (Range fallback) **before** boot. A missing
file, a non-OK response, a network error or an HTML SPA fallback becomes a
`no media` setup state with the expected `apps/web/public/<name>` path and
staging instructions; no canvas is left black and labelled `running`.
`window.machine` is only set after a real `running` state.

The PS/2 key map and make/break helpers moved to
`apps/web/src/ps2-keyboard.ts`, shared by both lab pages, with a Node unit test
(`apps/web/test/ps2-keyboard.test.ts`) for Shift+F10 (`2A,44,AA,C4`), arrows,
F-keys, auto-repeat and release. Browser gate:
`pnpm exec playwright test tests/browser/windows-lab.spec.ts` (3 tests, a few
seconds, no Windows boot) asserts the missing-media notice, retry, option
rewriting/restart including `boot=hd`, the no-CD `iso=none` path (no ISO
request, no false "no media") and no page errors. A manual control booted the
staged Alpine ISO through `/windows.html?iso=/v64/alpine.iso&disk=0&mem=512` in
under a second to `running`, with a focused canvas and forwarded keys.

Honest limits: the lab **installs Windows 10 LTSC 2021, first-boots it, binds
an Intel PRO/1000 NIC (`192.168.86.100`, real HTTP via the relay) and reaches a
local-account Explorer desktop** with `boot=hd`, a driver CD and `net=wisp`
(`experiments/windows/{driver,oobe}/`). tiny10 is stripped: Start/search do not
open, no activation or update completion is claimed, and input is slow under
full emulation. The original UDF-only ISOs still expose a stub ISO9660 tree, so
WinPE cannot read `sources\install.esd` from them (see
`experiments/windows/unattended/`). The lab needs a staged ISO and the pinned
`/v64/` assets; the committed test never boots Windows.

### Multi-machine lab `/multi.html` (verified)

`apps/web/multi.html` and `apps/web/src/multi-demo.ts` are a separate page next
to the single-machine demo; the default startup and `main.ts` are unchanged.
The page renders 2–4 cards (`?machines=`, default 2) and boots each through
`bootMachine()` from `@wirtualize/webmachine-runtime` with the Unkernel
backend, `worker: false`, no persistent disk and no network. Every card has its
own xterm, state pill, `uname -m` result, backend label, memory line and
start/stop/restart controls, and one runtime handle; nothing is shared between
cards.

Guest memory is reserved **before** a boot starts, against a page budget
(`?budget=`, default 512 MiB) with per-machine RAM from `?mem=` (clamped
64–1024, default 128 MiB). A card whose reservation would exceed the budget is
moved to `refused` with an explicit message and no machine is created; stopping
another machine releases its reservation and the refused card can then start.
The header shows the total (`used / budget MiB`) and each card shows its own
sized reservation.

The isolation check (`run in all`, or `window.__multi.runInAll()`) sends
`echo <card>-42` to every running machine in parallel and passes only when each
output contains its own marker, none of the other cards’ markers and exit 0;
per-card pass/fail badges and a page-level line report the result. Terminal
input is bound per card: clicking a card focuses its xterm and `onData` writes
only to that card’s handle. `window.__multi` exposes `machine(id)`,
`machines()`, `budget()`, `lastIsolation()` and `errors()` for the gate.

The gate is `pnpm test:multi` (`tests/browser/multi-machine.spec.ts`): four
cases covering the default 512 MiB budget and two idle cards, two real
machines with distinct API exec output and per-terminal keyboard routing,
stop/restart isolation, the memory refusal with a third machine at 256 MiB
each, and two Alpine machines when the image is staged. Latest run on this
host: 4 passed in 12.1 s with Alpine staged; without the image 3 passed and
the Alpine case skipped in 13.4 s. v64 is offered as the page backend only
when `/v64/build/libv86.js` and the staged manifest exist; it is hidden with a
note otherwise and is not exercised by this environment.

Honest limits: the lab proves separate machines, a memory budget and
per-machine isolation. It is **not** a scheduler: there is no placement,
time-sharing, migration or cross-machine snapshot, and the cards are separate
guest sessions. Cards do not use worker/SMP mode, persistent disks or
networking, and the unified runtime contract has no guest resize, so each
terminal keeps the guest’s boot geometry. No v64 multi-machine run is measured
here.

### Cross-browser pages: Firefox + WebKit (measured 2026-11-29)

`pnpm test:cross-browser` runs four page specs in Playwright Firefox 159 and
WebKit/WPE 27.2 (Playwright 1.65.1): the boot/COI gate, the diagnostics
drawer, `/multi.html` and the shared-folder sync gates. Latest run on this
host with isolated ports: **Firefox 14 passed / 2 skipped, WebKit 14 passed /
2 skipped, 28 passed / 4 skipped / 1.3 min**. Both skips per engine need the
Alpine image (`cross-browser` snapshot, two-Alpine multi), which is not staged
in this worktree; they are environment skips, not engine gaps. The specs use
feature probes (`navigator.storage.getDirectory`, Web Locks,
`BroadcastChannel`, clipboard read-back), not browser-name branching; only
Chromium's Clipboard permission grant is conditional because Playwright knows
that permission name only there.

| Feature (same assertion) | Chromium | Firefox 159 | WebKit/WPE 27.2 | Evidence / fallback exercised |
| --- | --- | --- | --- | --- |
| COI, SharedArrayBuffer, JSPI; SDK reports `framebuffer` only | pass | pass | pass | `cross-browser.spec.ts` |
| Base-shell boot, guest `exec`, xterm pointer focus + keyboard | pass | pass | pass | boot gate and multi-machine |
| Diagnostics fields, refresh, uptime, console counters | pass | pass | pass | `diagnostics.spec.ts` |
| `<dialog>` modal, Escape close, focus return, 390 px layout | pass | pass | pass | native `<dialog>` in both; no fallback needed |
| Clipboard write / status | pass | pass | pass | `writeText()` resolves in all three |
| Clipboard read-back (round-trip) | pass | pass | **denied** (`NotAllowedError`) | WebKit has no Playwright paste grant; download byte-check is the proof there |
| Selectable textarea fallback when clipboard + `execCommand` fail | pass | pass | pass | `diagnostics.spec.ts` stubs both APIs and reads the textarea |
| Download via Blob URL, filename, bytes equal the drawer JSON | pass | pass | pass | download event in all three |
| Multi-machine: 2 × 128 MiB, 512 MiB budget, stop/restart, per-card focus | pass | pass | pass | `multi-machine.spec.ts`; no Chrome-only API |
| Shared folder on OPFS | pass | pass | **OPFS unusable** | WPE `getDirectory()`/writes throw `UnknownError`; app probes and reports IndexedDB |
| Shared folder on IndexedDB, durable across reload | pass | pass | pass | forced `?shared=indexeddb` test |
| Web Locks serialisation (`coordination: web-locks`) | pass | pass | pass | two-tab concurrent upload + held-lock queue |
| BroadcastChannel presence (`presence: broadcast`, 2 tabs) | pass | pass | pass | two-tab gate |
| No Web Locks (`?shared-sync=none`) still writes and warns once | pass | pass | pass | `coordination: none` gate |
| OPFS missing → IndexedDB + notice (probe path) | pass | pass | pass | `getDirectory` removed before load |
| BroadcastChannel missing → `presence: none` | pass | pass | pass | `BroadcastChannel` removed before load |
| Folder upload: `webkitdirectory` attribute, `webkitRelativePath` tree | pass | pass | pass | attribute native in all three; Playwright cannot populate a native directory picker on Linux, so the same FileList shape is injected (annotated in the test) |
| `navigator.storage.persist()` request | granted/auto | **prompt waits** | **denied** | Firefox headless never resolves it; app bounds at 2 s, boots best-effort, and updates the state if answered later. WebKit returns false immediately |
| Persistent IndexedDB disk across reload (snapshot) | pass (staged image) | skip (no image) | skip (no image) | existing gate |

Fixes made for these engines:

- `requestPersistentStorage()` races `persist()` against a 2 s bound (default
  configurable) and reports `timedOut` instead of hanging the boot. A late
  permission answer updates the same state object. Without this, every
  `?persist=1` boot in headless Firefox stopped at “starting linux”.
- The diagnostics copy button now keeps a **visible, selectable textarea** with
  the exact JSON when `navigator.clipboard.writeText()` rejects, still tries
  `execCommand("copy")` from the click gesture, and labels the result via
  `data-method` (`clipboard`/`selection`/`none`). The download path is
  unchanged (Blob URL).
- The terminal `ResizeObserver` now fits on the next animation frame instead of
  inside the callback; WebKit otherwise emitted “ResizeObserver loop completed
  with undelivered notifications” as a page error when the drawer/viewport
  resized.
- No browser sniffing was added to the app. OPFS, IndexedDB, Web Locks and
  BroadcastChannel were already feature-detected; the tests now prove the
  fallbacks, including OPFS that exists but throws.

Remaining cross-browser gaps:

- **Safari is not tested or claimed.** WebKit/WPE 27.2 is the same engine
  family, not Safari; the WebKitGTK build (non-headless) and macOS/iOS are
  unavailable on this Linux host.
- WebKit/WPE 27.2 OPFS is unusable in this harness (`UnknownError` on
  `getDirectory`/write), so its durable folder is IndexedDB. Whether a newer
  WebKit or WebKitGTK has working OPFS is unmeasured.
- Clipboard **read-back** is denied in WebKit/WPE without a platform paste
  grant; the test verifies the copy method and byte equality through download,
  not the clipboard bytes. The fallback path is tested by stubbing.
- Playwright 1.65 cannot populate a native `webkitdirectory` picker on Linux
  (empty FileList in all three engines); the app's relative-path tree logic is
  driven with an injected FileList, and the attribute is asserted. A manual
  picker run is not automated.
- Only the base shell is exercised here (Alpine not staged); guest graphics,
  WebGPU and GL in Firefox/WebKit are not claimed (headless Firefox has no
  WebGL2/WebGPU; WebKit has WebGL2 but no WebGPU).

## Implemented

- pnpm monorepo: `@wirtualize/webmachine` SDK, `@wirtualize/webmachine-web`
  demo, `@wirtualize/webmachine-cli` (`wm`).
- Installable npm packages: all four publishable packages declare `engines`
  (Node >= 24), `publishConfig.access: public`, consistent
  `homepage`/`bugs`/`repository`, and ship `dist`, README and a per-package
  MIT LICENSE (copied from the root text). `pnpm pack:check` prints packed and
  unpacked sizes/entries and `pnpm check:install` extracts the tarballs into an
  empty project offline, imports the SDK and both runtime backends, and runs
  `wm --version`. Measured 2026-11-29: 116.9 KiB packed / 448.6 KiB unpacked
  across 92 files, excluding the 10.8 MiB `unkernel` wasm dependency.
- Embedding/hosting guide (`docs/embedding.md`): COOP/COEP, JSPI, wasm and
  image MIME types, distro/v64 asset layout, Range requirements, caching, CSP
  starting point and the Node-vs-browser capability difference.
- Self-contained architecture page (`docs/architecture.html`): the two
  backends, runtime contract, `.wmi` validation and trust, IndexedDB
  storage/snapshots and the capability boundary, with status chips and
  committed measurements. It opens from `file://` with no build or network.
- Reproducible demo recording (`scripts/record-demo.mjs`, `pnpm demo:record`):
  headless Chromium boots the base shell with no optional assets, types and
  verifies real commands, suspends/resumes, and re-encodes to a 40 s / 1.2 MB
  WebM plus poster in `docs/demo/` (`ffmpeg` required).
- Unkernel backend pinned to `0.2.0-261127-3b71fa5`.
- Lifecycle, states, events, output buffering, clean shutdown, `exec`,
  `spawn`, `sync`, `stats`, and in-session `snapshot` / `WebMachine.restore`.
- IndexedDB data disk with bundled template, opened in the SDK for inline
  bundled-kernel boots so its `CowDisk` identity/generation is retained;
  reset-disk action. Worker/custom-kernel boots keep the spec path and report
  `persistence.snapshot: false`.
- Vite demo with cross-origin isolation, Alpine auto-detection, restart and
  disk reset, live status bar.
- Diagnostics drawer (`apps/web/src/diagnostics.ts`): a pure
  `buildDiagnostics()` assembler plus a top-bar modal that refreshes, copies
  JSON and downloads `webmachine-diagnostics.json`. It reports the live
  version/backend/guest state, capabilities, boot stages and duration,
  `machine.stats()` (uptime, switches/idles/yields, cpus, block and JIT
  counters), page-observed console bytes/chunks and exec calls, persistent
  disk identity/generation, saved-snapshot format (chunked manifest or legacy
  record), WebGPU presenter state/stats, shared-folder backend, trust-store
  key count, loaded image signer/integrity summary and environment facts
  (COI, JSPI, user agent, IndexedDB, OPFS, hardwareConcurrency, WebGPU). The
  last boot/upload/resume failure is classified as `support-missing`,
  `image-invalid`, `image-untrusted`, `snapshot-corrupt`, `boot-timeout` or
  `unknown`. Node unit tests cover the assembler and taxonomy; the browser
  gate boots the base shell, checks every reported row, proves copy/download
  JSON round-trips, checks 390 px layout, and records a rejected `.wmi`
  upload as `image-invalid`.
- Framebuffer view with automatic tab switching, 60 fps canvas rendering,
  keyboard/mouse/wheel forwarding, and a one-click `glimmer` demo.
- Optional WebGPU framebuffer presenter (`?webgpu=1`): `frameView()` uploads
  the guest's native XRGB8888 bytes with `writeTexture` and one full-screen
  draw; 2D canvas fallback on no adapter, unsupported canvas or device loss.
  Rectangle damage tracking skips an unchanged frame, uploads one sub-rectangle
  for a small change, and reports `skippedUploads`/`partialUploads`/
  `uploadedPixels`/`presentedPixels` so the effect is measurable.
- Web Audio sink (`createAudioOut`), autoplay gesture handling, live audio
  state in the status bar; `glimmer` plays through it.
- Opt-in guest networking through a Wisp WebSocket relay, with Linux DHCP and
  DNS; a local test relay runs under Playwright.
- One-tab IndexedDB lock (Web Locks, BroadcastChannel fallback) held for the
  machine's lifetime; the second tab boots with an in-memory disk and an
  explicit notice. Persistence status is verified against the actual store.
- SMP: a `cpus` option, SMP-kernel asset detection, worker-mode requirement
  enforced, and a 2-CPU browser test.
- `.wmi/1` machine definitions with schema/path validation, layer SHA-256
  checks, `wm image create|inspect` and `wm boot --image`.
- Single-file `.wmi` containers: deterministic gzip+ustar with a documented
  layout, `wm image pack|inspect|unpack`, archive bounds/checksum validation,
  size/SHA-256 verification from the archive, safe extraction, and transparent
  temporary extraction for `wm boot --image`.
- Browser image loading: the demo verifies an uploaded container and boots its
  distro through a read-only in-memory BlockDevice; invalid uploads are
  rejected without touching the running machine. `tests/browser/` covers the
  valid, invalid and trust-required upload paths.
- Demo suspend/resume: snapshot to memory, verified state transition, resuming
  the same guest with its files intact. Snapshots are also encoded and stored
  in IndexedDB, so a machine can be resumed after a page reload. Durable
  snapshots use the gzip container (`KWZIP01`, ADR-0009) when the runtime has
  `CompressionStream`; `restoreBytes()` still reads raw snapshots written by
  older builds. The durable copy is now a JSON chunk manifest under `latest`
  plus records at `latest:chunk:<index>` (4 MiB default, whole-container
  SHA-256 and a SHA-256 per chunk); missing/corrupt chunks are refused by
  index, legacy single-record values still load, and a new save replaces them.
  With the
  persistent disk, suspend reuses the sealed `CowDisk` in session and reloads
  reopen the same IndexedDB store; Unkernel checks identity and generation.
  After a reload the demo defers the automatic boot and offers *resume saved*
  first, because booting would advance the disk generation.
- Shared folder: a MemoryFs is mounted at `/mnt/work` over 9p; the demo can
  upload host files or whole directories, browse nested directories with a
  breadcrumb, create a directory, download a file, and sees guest writes live.
  The tree persists across reloads in OPFS when it is writable, otherwise in
  the existing `webmachine-workspace` IndexedDB store, otherwise in memory
  with an explicit "memory (not durable)" badge. Paths are validated in the
  host-side folder API (no `..`, absolute paths, backslashes or empty
  segments). Old root-only IndexedDB files are migrated without loss.
  Two tabs of the same origin share the folder: mutations run under
  `navigator.locks.request("webmachine-shared-folder")`, a host mutation
  reloads the stored tree after taking the lock, and a BroadcastChannel reports
  `tabs`/`otherTabs`/`peerBusy` with an “another tab …” notice. Without Web
  Locks it still works and reports `coordination: none` with a one-time warning
  (ADR-0010 §8).
- Concurrent machines: two independent worker-backed machines boot and execute
  programs in parallel in one page; the demo still presents one at a time. The
  experimental `/multi.html` lab goes further at the API/page level: 2–4
  separate Unkernel machines with per-card xterm/lifecycle, a page guest-memory
  budget that refuses an over-budget boot, and a cross-machine isolation check
  (`pnpm test:multi`). No scheduling or migration.
- Unified runtime package: `bootMachine({backend})` normalizes console, exec and
  stop over Unkernel and v64 while preserving each backend's capabilities.
- Experimental `@wirtualize/webmachine-v64`: full-system x86-64 boot, BIOS or
  OVMF UEFI firmware, 1–8 CPUs, ACPI, a memory or sparse IndexedDB disk, serial
  console/replay, honest serial-shell `exec`, stats, VGA PNG/frame access,
  SHA-256 verification of the wasm/plugins/firmware before use (verified bytes
  passed to v64 as buffers or blob URLs), an opt-in whole-ISO size+hash check,
  harness/server reuse and a Playwright proof. Not in `packages/core` yet.
- v64 browser lab `/v64.html`: pinned build loading, 512 MiB/one-CPU Alpine
  boot, VGA canvas, serial log/command form, PS/2 keyboard forwarding and a
  deterministic Playwright gate with committed evidence. Separate from the
  aarch64 demo; assets are staged locally and gitignored.
- Playwright browser tests, Node integration tests, benchmark harness.
- Governance docs, ADR-0001 and ADR-0002.

## Security hardening

Independent audit: `docs/research/security-audit.md` (read-only review of
untrusted `.wmi` images, layer bytes, signatures/trust and filesystem writes).

Fixed on `fix/security-findings`:

- **F1 (high)**: every layer in `wmi/1` now requires a positive `size` and a
  64-hex `sha256`, local or remote, sidecar or container. `wm image inspect`,
  `wm image verify` and `wm boot --image` reject a manifest that omits either.
  This is an intentional breaking change for old hashless sidecars: they can no
  longer be inspected or booted, because a signed manifest did not bind their
  bytes. `wm image create` already emitted both fields, so its output is
  unchanged. Tests: `packages/core/test/image.test.ts` (“a layer must carry
  both…”, “remote layers need…”) and `packages/cli/test/image.test.ts`
  (“image inspect, verify and boot reject a layer without size/sha256”).
- **F2 (high)**: `wm boot --image` downloads remote sidecar layers into a
  private `wm-wmi-*` temp file, verifies byte length and SHA-256 while
  streaming, and boots that local verified file; redirects are followed only to
  http(s), up to five. `inspect` performs no fetch and reports
  `remote: true, verified: false`; `image verify` reports
  `layerBytesVerified: false` for sidecars. Tests:
  `packages/cli/test/security.test.ts` (“remote sidecar layers are fetched and
  verified before boot”; mismatched bytes, matching bytes, non-http redirect).
- **F3 (medium)**: the browser loader streams gunzip with a running byte
  counter and aborts as soon as the 2 GiB total cap would be exceeded (tests
  can lower the cap). CLI sidecar hashing streams and stops at the declared
  size instead of reading the whole layer. Test:
  `apps/web/test/wmi-container.test.ts` (“the browser loader stops a
  decompression bomb…”) plus the streaming hash path used by
  `packages/cli/test/image.test.ts`. Measured locally: a 65,250-byte gzip
  expanding to 64 MiB, capped at 1 MiB by the test option, is rejected in
  ~15 ms with ~1 MiB RSS growth (the old loader buffered the full expansion).
- **F4 (medium, partially fixed)**: the v64 SDK now verifies the small
  artifacts it can before v64 is constructed. `V64BootSpec.artifacts` accepts a
  `*Sha256` pin for the wasm core, display adapter plugin, SeaBIOS, VGA BIOS,
  OVMF code/vars, the OVMF Secure Boot pair and the TPM plugin/libtpms wasm.
  The SDK fetches each used artifact, hashes the exact bytes with
  `crypto.subtle`, and passes them to v64 as an ArrayBuffer or a `blob:` URL
  (URL-only options), so there is no verify-then-refetch window. A mismatch
  throws `V64IntegrityError` naming the artifact before the guest starts; an
  absent pin is reported as `unrecorded`, not as verified. `stats().integrity`
  and `stats().iso.sha256Verified` distinguish verified from recorded-only.
  The 66 MiB ISO remains streamed by default and is labelled "recorded, not
  verified"; opt-in `iso.verify: true` downloads it, checks size + SHA-256 and
  boots the buffer, refusing images over `iso.verifyMaxMiB` (128 MiB default).
  Residual: `libv86.js` already executes before the SDK can hash it, so a
  same-origin JavaScript compromise is out of scope; the default ISO is not
  hashed unless opted in; blob delivery needs a CSP that permits `blob:`.
  Tests: `packages/v64/test/integrity.test.ts`,
  `tests/browser/v64-demo.spec.ts` (happy path, corrupted SeaBIOS, opt-in ISO).
- **F5 (low)**: the browser loader verifies every accepted layer's size and
  SHA-256, not just the distro. Test: `apps/web/test/wmi-container.test.ts`
  (“the browser loader verifies every local layer, not just the distro”).
- **F6 (low)**: the browser has a per-origin author trust store
  (`apps/web/src/trust-store.ts`; IndexedDB `webmachine-trust`, keyed by the
  SHA-256 SPKI fingerprint). Names and Ed25519 SPKI keys are validated and the
  fingerprint is recomputed on every read. The loader accepts `trustedKeys` and
  `requireTrusted`, returns the signer's presence/fingerprint/trusted name, and
  the page shows `unsigned`, `signed · untrusted` or
  `signed · trusted (<name>)` with a trust panel (pin by name, remove).
  `?requireTrusted=1` / the checkbox rejects unsigned and untrusted uploads
  before the running machine is touched; the default stays permissive but a
  valid untrusted signature is always labelled. A present-but-invalid signature
  is still rejected, and layer hashing is unchanged. Tests:
  `apps/web/test/trust-store.test.ts`; Playwright “trusts, labels and untrusts
  a signed .wmi signer in the browser” and “requireTrusted rejects an unsigned
  .wmi upload without disturbing the machine”. Browser trust is TOFU, per
  origin/profile, public keys only and unencrypted; it is not shared with the
  CLI keyring and has no revocation/expiry.
- **F7 (low)**: `wm image unpack --force` writes a sibling temp file and
  renames it over the destination, so an existing hardlink is replaced rather
  than written through. Test: `packages/cli/test/security.test.ts`
  (“image unpack --force replaces a hardlink…”).
- **F8 (low)**: `wm image keygen --force` refuses symlinked key paths even with
  `--force` and writes temp+rename. Test:
  `packages/cli/test/security.test.ts` (“image keygen --force refuses a
  symlinked output path”).
- **F9 (low)**: `wm boot --image ... -- cmd` installs SIGINT/SIGTERM cleanup
  for its tracked temp directories before re-delivering the signal. Test:
  `packages/cli/test/security.test.ts` (“boot --image removes its temp
  directory on SIGTERM”).
- **F10 (low)**: `wm image create` refuses `--out` that resolves to the
  `--distro` input (including an existing hardlink to it) and writes its output
  atomically. Test: `packages/cli/test/security.test.ts` (“image create refuses
  to overwrite its distro input”).
- **F11 (low)**: layer paths reject C0/C1 control characters and CLI error
  output escapes them (`\x1b`), so a manifest cannot inject terminal escape
  sequences. Tests: `packages/core/test/image.test.ts` (“layer paths reject
  terminal control characters”) and `packages/cli/test/security.test.ts`
  (“CLI errors never echo raw control characters…”).

Remaining/open from the audit (not implemented here): F12 (attacker-controlled
distro/ISO/Wisp URLs), F13 (`?diskname=` namespacing/quota), F15 (fail-closed
keyring policy), F16 (release provenance/npm signatures) and F17 (guest-boundary
notes). F6 is closed by the browser trust store and F14 by the
`machine.display` canonicalization fix above.

## Known limitations

- `/multi.html` runs **separate machines**, not a scheduler: guest memory is
  reserved per boot against a page budget, but there is no placement,
  time-sharing, migration or cross-machine snapshot, and each card is its own
  guest session. The lab uses Unkernel with `worker: false`, no persistent disk
  and no network; the unified runtime contract exposes no resize, so terminals
  keep the guest's boot geometry. Its v64 backend option is hidden unless the
  `/v64` assets are staged, and no v64 multi-machine run is measured.
- The production backend is still only aarch64 Unkernel. The x86-64 v64
  backend is a separate Stage 1 MVP. It takes 1–8 CPUs (ACPI forced above 1),
  BIOS or OVMF UEFI on q35 or i440fx (with v64's required `qemu_compatible`),
  a TPM 2.0 device, a memory or sparse IndexedDB disk, and a wired-but-ungated
  Secure Boot option; the Linux/ISO gates stay at one CPU because 2+ cores
  stall the Alpine ISOLINUX path. The Windows disk reaches a **2-vCPU desktop**
  with the opt-in multicore JIT (`smpJit`): 16.3 min to the `wm` desktop,
  `NUMBER_OF_PROCESSORS=2`, NIC/HTTP working; the interpreted path reached no
  sign-in in 62.6 min (`experiments/windows/smp/`). Guest networking is opt-in
  (`network: "wisp"`),
  and the backend has no audio or USB, and no Linux graphical
  desktop; `capabilities.display` says `text-vga`
  even when a guest draws graphics. No general Windows, gaming or DOS support
  is claimed beyond the measured stripped tiny10 desktop. The
  `/v64.html` and `/windows.html` lab pages need locally staged assets
  (`pnpm setup:v64`, `pnpm setup:v64-demo`, and `-- --tpm` for the LTS ISO);
  OVMF, Secure Boot and TPM files are staged and hash-checked there.
  `/v64.html` passes the manifest's pins for the used artifacts, so the SDK
  hashes them before v64 starts; the TPM path is not exercised by the demo
  because those files are not staged by default. The UEFI and TPM paths have
  gates (`pnpm test:v64-demo`, `pnpm test:v64-tpm`,
  `pnpm test:v64-tpm-uefi`); Secure Boot has none because no signed ESP is
  committed. The ISO is streamed and labelled recorded-not-verified unless
  `?verifyiso=1`; verification holds the image in memory and is refused above
  `iso.verifyMaxMiB` (128 MiB default). `libv86.js` runs before the SDK and is
  not runtime-verified. `/windows.html` is a second front end for Windows
  installer and installed-system media; the measured LTSC run installs,
  first-boots, binds the e1000 NIC and reaches a local-account desktop. Only two
  x86 guests are gated: Alpine (serial shell) and Debian 13's netinst
  **installer language screen** (`pnpm test:v64-debian`, no installation).
- Networking requires an external Wisp relay and has Wisp's limits: no
  half-close, placeholder DNS addresses, no IPv6/UDP/inbound connections. The
  bundled test relay is development-only and must not be exposed publicly.
- Audio playback is implemented but only verified for one guest program;
  capture/microphone and multi-stream mixing are not supported. The display
  path is a 2D framebuffer with an optional WebGPU presenter. Uploads are
  damage-driven on **both** paths: an unchanged frame draws from the existing
  texture/canvas (`skippedUploads`), a small change writes one bounding
  rectangle (`partialUploads`, `uploadedPixels`), and a first frame, resize,
  unusual layout or a change covering ≥50% of the frame writes the whole frame.
  The 2D path converts and `putImageData`s only the rectangle; the WebGPU path
  uses `writeTexture` with an origin. The tracker compares two full
  framebuffers in JavaScript on every present (the guest exposes no dirty
  region): 1.8 ms at 640×480, 5.7 ms at 720p and 11.5 ms at 1080p here. At
  640×480–1920×1080 the 2D damage path is 1.7–2.4× faster than its own
  full-frame path because it avoids the full RGBA swizzle. WebGPU saves the
  same 0.4–1.6% pixel writes but is scan-bound under SwiftShader (the queued
  full `writeTexture` measures cheaper in CPU time), so it wins mainly on a
  mostly static guest and on any adapter where the copy is expensive. 720p+
  is byte-exact but the Intel hardware path was not re-measured here (no system
  Vulkan ICD; only bundled SwiftShader). Guest OpenGL is opt-in: `gl` alone is
  readback-only via virgl on software WebGL2 here, while presenting a KMS GL
  client in the page needs both `gl` and `gpu` and a WebGL2-capable browser
  (`machine.gpu`, gated by `tests/browser/guest-gl.spec.ts`). The hardware-GPU
  presentation path was not re-measured here and Vulkan is not wired.
  Worker/SMP mode still uses 2D.
- Shared-folder trees persist across reloads in OPFS when available and
  writable, with IndexedDB as the fallback and for browsers without OPFS
  (ADR-0010). OPFS is still origin storage and may be evicted under quota
  pressure; the demo does not request persistent storage. A browser with
  neither keeps the folder in memory and says so. Symlinks created in the
  guest are readable over 9p but not persisted. Two tabs of one origin
  serialise mutations with Web Locks (15 s wait, then a documented failure with
  nothing written) and host writes reload storage first, so a tab does not
  shadow a file it has not seen. Files are whole-file writes: serialised
  last-writer-wins for the same path, no merge; a guest directory rename
  rewrites that subtree. BroadcastChannel presence/change notices are
  best-effort, there is no stored revision counter, and OPFS/IndexedDB
  eviction is still possible (ADR-0010 §8). Worker/SMP mounts are
  not supported: Unkernel mounts an `Fs` where the 9p server runs and the SDK
  has no transfer/proxy for a page-thread `Fs` into a worker, so the demo
  hides the panel there.
- SMP is verified with 2 CPUs and the release SMP kernel; more CPUs are
  untested. The measured parallel speedup is 1.35× (68% of ideal) on two
  shell loops; SMP adds boot time and worker transport overhead.
- Snapshots work with the persistent disk inline with the bundled kernel or an
  inline custom kernel, and in worker/SMP mode: same-session inline resume
  reuses the sealed `CowDisk`; a reload, custom-kernel or worker/SMP resume
  reopens the same IndexedDB store only while its identity and write generation
  still match. Any boot or other writer after the snapshot advances
  the generation and is refused (surfaced, never bypassed). Worker/SMP cannot
  take a `dataDisk` object across the worker boundary; pass `persistence: true`
  to reopen the store. Wisp-enabled machines still hide suspend because the
  network identity is not proven.
- Streaming suspend/resume (ADR-0015) bounds what the SDK and the page add, not
  Unkernel's own copy: one full guest image per direction remains, because the
  backend copies the used pages before a caller sees a snapshot and resumes only
  from a complete image. In worker mode the kernel keeps that image after a
  restore (`Kernel.opts.restore`, Unkernel 0.2.0-261127 `core.mjs:16950`,
  `17622`, `17689`; the worker boot spec keeps it too), so the exact upstream
  fix is to clear the restore reference after `loadSnapshot()` and keep a
  boolean for `kw_resume`/secondary-CPU resume, plus clearing `spec.restore`
  in the worker boot handler (design in ADR-0015). A suspend needs room for the
  old and the new snapshot until it commits; if the store fails, the compressed
  snapshot stays in memory only. If the final commit completes only after its
  10-minute deadline, the guest runs on and both stored snapshots are dropped.
  While one tab is suspended, a second tab's suspend is memory-only. `start()`
  on a machine that was resumed and then stopped throws. Firefox, WebKit,
  power loss and guests above 512 MiB are unmeasured.
- The buffered snapshot calls are optional and CPU-bound: `snapshotCompressedBytes()`
  gzips the whole raw encoding on the calling thread (raw and compressed
  buffers are held together), and `restoreCompressedBytes()` decompresses the
  complete container, not a stream, so peak memory includes the full raw
  snapshot. The u32 header length caps a container at 4 GiB - 1 of raw bytes
  (larger encodings are refused, not truncated). It is not a compatibility
  change: a restore still requires the same kernel build and devices, and
  `capabilities.snapshotCompression` is false where the stream classes are
  missing. Worker/SMP and inline custom-kernel persistent disks now stream
  through the same path (ADR-0003 addendum); worker restores still pin
  Unkernel's copy of the restore image until the upstream change above.
  `splitSnapshotChunks()`/`joinSnapshotChunks()` (ADR-0009) still
  need the complete container in memory; `snapshotToChunks()` and
  `restoreFromChunks()` (ADR-0015) do not. The default 4 MiB
  chunk is larger than the current idle ~3.9 MB Alpine container, so that
  snapshot is one record; larger/dirtier guests (measured: +6 MiB
  incompressible pages → 10.2 MB, 3 chunks) or `?chunkKiB=` produce several.
  A missing chunk invalidates the snapshot; the demo publishes a new snapshot and
  drops the old slot in one transaction, but does not deduplicate snapshots.
- Boot time measured in Chromium, Firefox 159 and WebKit 27.2 (WPE). All three
  have COI, SAB and JSPI; `pnpm test:cross-browser` now runs the boot gate,
  diagnostics, multi-machine and shared-folder specs: Firefox 14 passed / 2
  skipped, WebKit 14/2, 28 passed / 4 skipped / 1.3 min (the skips need the
  unstaged Alpine image). The earlier 3-check boot/input/snapshot run was
  Firefox 3/3, WebKit 3/3, 12.4 s. Headless Firefox has no WebGL2/WebGPU here, WebKit
  has WebGL2 but no WebGPU, and the SDK reports the framebuffer only in both.
  WebKitGTK is not Safari, but it is the same WebKit/JavaScriptCore engine
  family; Safari itself is not available on a Linux host. On Linux,
  Playwright's Firefox needs GTK 3 and the WPE bundle wrapper needs the staged
  system libraries (host setup, not WebMachine).
- Persistence is IndexedDB only; quota/eviction behavior is reported by the
  backend but not yet stress-tested. `navigator.storage.persist()` is bounded
  at 2 s so a pending permission prompt cannot block boot; Firefox headless
  leaves that prompt unanswered and is reported best-effort. A late answer
  updates the state, but durability is still a browser decision.
- Cross-browser page gates cover Firefox 159 and WebKit/WPE 27.2, not Safari.
  WebKit/WPE 27.2 exposes OPFS but every operation throws `UnknownError`, so
  the shared folder runs on IndexedDB there and reports the fallback. WebKit
  also denies clipboard read-back; the diagnostics copy is write-verified
  and byte-checked through download. See “Cross-browser pages” above.
- Alpine/Debian images are not committed; the demo falls back to the base
  shell without them.
- `.wmi` images may carry an Ed25519 signature over the canonical manifest
  (`55eccd9`). Unsigned images still load. A signature that does not verify
  fails `inspect`, `unpack`, `boot --image`, and the browser loader.
  `wm image verify --key` pins a public key; without that key, verification
  only checks the key embedded in the manifest, which does not prove
  authorship. A local named keyring (`--keyring`, `$WM_KEYRING`, else
  `$XDG_CONFIG_HOME/webmachine/trust`) pins author keys; trusting a key is
  trust-on-first-use. Entries can expire (`wm key trust --expires`), be
  revoked as a durable tombstone (`wm key revoke`) or rotated to a successor
  the old key signed (`wm key rotate`), and verification distinguishes
  `untrusted`, `expired` and `revoked` (ADR-0013). There is still no CRL,
  transparency log, remote lookup or automatic sync: trust moves between
  machines and between the CLI and browser stores only in a trust bundle that
  someone exports and imports (ADR-0017). `untrust`/remove keep a hidden
  removal tombstone that exports as a revocation, while a live re-pin
  supersedes it. The bundle is unsigned: a hostile one can revoke or shorten
  keys, but cannot add trust without approval. Inspect/unpack/boot decompress the archive into memory
  (capped at 2 GiB total, 1 GiB per layer) rather than streaming.
- The `wm` CLI is intentionally minimal.
- The packages are packed and clean-room installed locally but are **not
  published to a registry** in this change. Version stays 0.1.0; registry
  auth, `publishConfig` enforcement, provenance/signing and CDN transfer sizes
  are unmeasured. The offline proof extracts the four tarballs and copies the
  pinned `unkernel` package from the local pnpm store instead of resolving it
  from a registry, so registry metadata is not exercised.
- Diagnostics are a point-in-time report of what the page already exposes, not
  a profiler, log stream or crash reporter. Opening/refreshing the drawer is
  the only collection; nothing is stored or uploaded. Console bytes/chunks and
  exec calls are counted by the demo page itself (`consoleText()` history plus
  output events; calls made through the page's `machine.exec`), so work done
  inside the worker/guest is not a separate counter. Failure classification is
  stable but heuristic: Unkernel's `BootError.stage === "support"` is used
  directly, while image/snapshot/timeout categories read the error message
  because the SDK has no finer code. The export includes the browser user
  agent and may include loaded image/file names; it deliberately omits console
  buffers, public keys, whole fingerprints and private data. Snapshot SHA-256
  is the public container hash. The drawer is not persisted across reloads.
- All four packages declare Node >= 24 for tooling, but
  `@wirtualize/webmachine-v64` is browser-only at runtime and ships no v64
  bundle, BIOS, firmware or ISO. Distro images and v64 media remain
  user-staged assets, not npm content.

## Active work

- Research tracks complete: `docs/research/unkernel.md`,
  `docs/research/x86-strategy.md`, `docs/research/webgpu.md`,
  `docs/research/wine.md`, `docs/research/steam-frame.md` (Steam Frame/ARM64
  plus Proton/FEX, with Verified/Reported/Unclear labels), and
  ADRs 0001–0017.
- x86-64 browser lab merged and verified: `/v64.html` boots Alpine, serial
  exec and evdev keyboard delivery; assets are staged locally and gitignored.
- Persistent-disk snapshots merged: SDK-held CowDisk, in-session and reload
  resume, real generation mismatch rejection.
- Chunked durable snapshots (merged): the unchanged `KWZIP01`
  container is split into a manifest plus 4 MiB records with whole-container
  and per-chunk SHA-256; the demo writes them under `latest` and
  `latest:chunk:<index>`, joins on resume, refuses a missing chunk by index,
  and still reads the legacy single-record format. Storage chunking only: no
  encoder or streaming change; ADR-0009.
- Windows-on-v64 track: the SDK gained OVMF UEFI, 1–8 CPUs, `extended_memory_size`
  above 2 GiB and the sparse IDB disk (ADR-0007). tiny10 (Windows 10 19044)
  installs from rebuilt ISO9660+Joliet media and reaches a local-account
  Explorer desktop with an e1000/Wisp NIC (`experiments/windows/{media,driver,oobe}/`);
  the earlier "Setup lists no disks" reading came from unreadable media and is
  not established. The HPET phase-0 interrupt was the Windows 11 24H2/25H2 HAL
  deadlock and its fix is in the default v64 patch set (ADR-0014). **2026-12-29:**
  nano11 25H2 on a host-applied, IndexedDB-preloaded disk under SeaBIOS boots
  past OOBE to the Windows 11 lock screen and first logon (`explorer.exe`
  running) after an offline setup-dialog fix and an OOBE console skip creating
  local admin `wm`; the VGA canvas was black after Welcome, so a **visible
  desktop is not claimed**. The run used `--no-hpet` and lab v64 patches (TSC
  timekeeping, RDTSC/ARAT); the default patched build has not booted Windows.
  Analysis: `docs/research/nano11-boot.md`, `experiments/windows/nano11/`.
  `feat/windows-readable-media` rebuilt tiny10 with ISO9660+Joliet
  (`experiments/windows/media/`): WinPE reads `install.esd` and Setup reads its
  metadata, then stops on the answer file's Home key vs the ESD's
  `EnterpriseS` image. `feat/windows-unattended` and `feat/v64-tpm` are merged.
- Guest OpenGL merged: opt-in `gl`/`gpu`, `machine.gl` status and an optional
  Debian gate. Debian 13.7 Mesa 25 reports `virgl`; host is virglrenderer
  (wasm) on WebGL2; a 64×64 GLES2 draw read back 4096 non-zero pixels
  (red/green halves). Verified on SwiftShader and on hardware WebGL2 (Intel
  UHD 620, ANGLE/Vulkan). **2026-12-29 (ADR-0016):** a guest GL KMS client's
  scanout is presented in the page via `machine.gpu`/`ScanoutPresenter`
  (`gl` + `gpu` + WebGL2), with bounded guest sizes, source-aware display
  events and context-loss release; `tests/browser/guest-gl.spec.ts`,
  `tests/bench/guest-gl.mjs`, `bench/results/2026-12-29T18-31-44-611Z-guest-gl.json`.
  Presentation variants were measured on SwiftShader only; worker-mode
  virtio-gpu command guard remains unverified.
- WebGPU presenter merged: `frameView()` + `WebGpuPresenter`, WGSL fullscreen
  draw, byte-exact offscreen readback and 2D fallbacks. Unchanged frames skip
  the upload (`cb81ace`): node tests 4/4, and `display-webgpu` asserts the
  second present of the same bytes draws without another `writeTexture`.
  A 120-frame animating SwiftShader bench (2d-reuse median 0.905 ms, WebGPU
  1.385 ms, byte-exact) does not measure that skip. Earlier SwiftShader numbers:
  2D buffer-reuse 0.823 ms/frame, WebGPU page canvas 0.808 ms, offscreen
  0.748 ms at 640×480. Hardware run on `shard` (Intel UHD 620, ANGLE/Vulkan):
  adapter `intel/gen-9`, `pnpm test:webgpu` 6/6, 2d-reuse 3.505 ms vs WebGPU
  2.105 ms, byte-exact. Both hosts' numbers are kept in `bench/results/`.
  **2026-12-04:** the 2D fallback gained the same rectangle damage
  (`Canvas2dPresenter`), and both paths are measured byte-exactly at 640×480,
  1280×720 and 1920×1080. On SwiftShader the 2D damage path writes 0.4–1.6% of
  pixels and is 1.7–2.4× faster than a full-frame write; WebGPU damage saves
  the same pixels but remains scan-bound in software. The Intel hardware path
  was not re-measured (no system Vulkan ICD in this environment). Browser gate
  9/9; `bench/results/2026-12-04T07-58-18Z-display-webgpu.json`.
- Next implementation (in priority order):
  0. Windows follow-ups: the stripped tiny10 image is installed, first-boots,
     has a working e1000/Wisp NIC and reaches a local-account Explorer desktop
     (`experiments/windows/oobe/`). Windows 11 25H2 now reaches the lock screen
     and first logon on a preloaded disk under SeaBIOS (2026-12-29), but a
     visible desktop is not yet claimed and the run used lab patches/`--no-hpet`
     rather than the default patched build; re-run on the default build and
     capture the desktop. `V64BootSpec.smpJit`
     (`experimental_smp_jit`) is exposed and measured: 2 vCPUs reached the `wm`
     desktop in 16.3 min with `NUMBER_OF_PROCESSORS=2`, `wmic cpu` 2/2 and
     working NIC/HTTP (`experiments/windows/smp/`); without it the interpreter
     reached no desktop in 62.6 min. Still open: a repeat run and stability
     matrix, a Task Manager Performance capture (the stripped image would not
     leave “few details”), an elevated evidence script, and `parallel: true`
     vCPU workers; then a non-stripped image with Start/search and activation,
     Windows Update completion, and official Win10 22H2 media (still UDF-only
     locally).
  1. `.wmi` trust follow-ups: the CLI keyring (`wm key trust`, `verify
     --trusted`, `--require-trusted`) and the browser's per-origin trust store
     (`?requireTrusted=1`, signer badge/panel) are in place, both
     carry key expiry, revocation tombstones and rotation records (ADR-0013),
     and trust moves between them by hand-carried bundle (ADR-0017,
     2026-12-24). Still open: no automatic distribution or CRL, so a revocation
     reaches only where someone imports it; `untrust`/remove leave nothing to
     export; an image session needs its image reopened after a reload, because
     the distro disk is not stored.
  2. Hangover/ARM64EC/FEX is adopted (ADR-0005); x86-64 and i386 console PEs
     both run. A byte-checked **wined3d D3D9** device/frame now passes on Mesa
     **llvmpipe** (3/3) and now over browser **virgl** (3/3, byte-identical
     `7a1f26c5`, with two guest Mesa overrides). A real 32-bit Windows GUI app
     (PuTTY) and the 7-Zip installer/GUI now work under `wowbox64.dll`, and an
     i386 Direct3D 9 frame passes 3/3 on the same path. The x86-64 PuTTY build page-faults
     under ARM64EC/FEX, so arbitrary x86-64 GUI apps are not claimed.
     D3D11/DXVK only after a Vulkan 1.3 capability check.
  3. First-run cost: a prebuilt Hangover/Wine image or persistent 8 GiB disk
     so prefix/install time is not paid each session.
  4. ~~Partial (rectangle) damage and 720p+ presentation on the measured hardware
     path.~~ **2026-12-04:** rectangle damage now covers the 2D fallback too, and
      640×480, 1280×720 and 1920×1080 are byte-exact on both paths. The 2D damage
      path writes 0.4–1.6% of pixels and is 1.7–2.4× faster than full-frame; the
      WebGPU path is scan-bound under SwiftShader. The Intel hardware path could
      not be re-measured here because this environment has no system Vulkan ICD
      (only Chromium's bundled SwiftShader). **2026-12-31:** the full-frame
      damage compare now runs in a 496-byte WebAssembly SIMD module over a
      two-slot shadow copy (staging copy + SIMD scan, slot swap on commit; JS
      fallback when SIMD is unavailable; `apps/web/src/damage-scan.ts`,
      `scripts/build-damage-scan-wasm.mjs`, `apps/web/test/damage-scan.test.ts`).
      Node 26 microbenchmark at 1080p: unchanged 4.3 ms vs 12.8 ms, moving block
      5.3 ms min vs 11.6 ms min. Browser `pnpm bench:display` (SwiftShader,
      2026-12-31, `bench/results/2026-12-31T19-50-33Z-display-webgpu.json`,
      verified, all `maxChannelDiff` 0): 2D 1080p partial 4.19 ms vs 23.99 ms
      full (0.17×); WebGPU 1080p partial 4.92 ms vs 2.41 ms full (2.04× — still
      scan-bound at 1080p, down from 18.3 ms). The report records the actual
      last-scan engine `damageScan: wasm|js`.
      Remaining: re-run on a host with a hardware Vulkan ICD, and consider
      guest/backend dirty-region hints or a worker-side diff if the staging
      copy is still the bottleneck.
  5. ~~Streaming snapshots.~~ **2026-12-24:** done for the SDK and storage share
     (ADR-0015). **2026-12-31:** worker/SMP and inline custom-kernel persistent
     disks also snapshot/restore (ADR-0003 addendum; browser gate in
     `tests/browser/snapshot-streaming.spec.ts`). Remaining: the backend's own
     guest image (needs Unkernel to lend the held memory on commit and to fill
     new memory through a loader on restore), and clearing the restore image in
     worker mode after boot; exact API change in ADR-0015.
  6. ~~Guest-GL page presentation, context-loss recovery and `gpu`/virtio scanout.~~
     **2026-12-29:** done for the SDK/demo: `machine.gpu`/`ScanoutPresenter`
     present a KMS GL client's scanout with `gl` + `gpu` + WebGL2, context
     loss/renewal and bounded guest sizes are handled (ADR-0016;
     `tests/browser/guest-gl.spec.ts`, `tests/bench/guest-gl.mjs`). Worker-mode
     kernels now have the same virtio-gpu command bound enforced in their
     worker source (`worker-gpu-guard.ts`; Node worker boot and transformation
     tested, browser worker+GL not rerun).
  7. Safari on a Mac host (WebKit/WPE is already green). The second
     non-Alpine x86 image (Debian 13 installer screen) landed 2026-11-29.

## Branches and worktrees

- `main`: integration branch, this state.
- `feat/v64-backend`: merged into `main` at `0525265` after an independent
  rerun; its worktree was removed. The experiment remains in
  `experiments/v64/`.
- `feat/v64-sdk`: merged into `main`; worktree removed. The SDK and proof live
  in `packages/v64/`.
- `feat/webgpu-present`: merged into `main` at `7d9286b`; worktree removed.
- `feat/v64-demo`: merged into `main`; worktree removed. Page, asset staging
  and the Playwright gate live under `apps/web/` and `scripts/`.
- `feat/persistent-snapshots`: merged into `main`; worktree removed. ADR-0003
  and the SDK-held CowDisk path are in `packages/core/`.
- `feat/snapshot-compression`: merged into `main`; gzip snapshot container
  (ADR-0009), the compressed bytes API and the compressed durable demo path.
- `feat/guest-gl`: merged into `main`; worktree removed. ADR-0004, the optional
  GL gate and the Debian readback evidence are in the tree.
- `feat/wmi-container`: merged; worktree removed.
- `feat/wine-gate`: merged into `main`; worktree removed. Wine smoke harness
  and Box64 evidence are in the tree.
- `feat/wine32`: merged into `main`; worktree removed. i386 WoW64 gate and
  evidence are in `experiments/wine32/`.
- `feat/fex-wine`: merged into `main`; worktree removed. Hangover/ARM64EC
  harness and the 8 GiB measured result are in `experiments/fex/`; ADR-0005.
- `feat/d3d9`: merged into `main`; worktree removed. wined3d D3D9 device +
  byte-checked frame on llvmpipe in `experiments/d3d9/`; `docs/d3d9.md`.
- `feat/d3d9-virgl`: merged into `main`; worktree removed. The browser virgl
  gate now passes 3/3 and keeps the earlier blocked sRGB evidence in
  `experiments/d3d9-virgl/results/`.
- `feat/windows-unattended`: merged into `main`. Answer file, WinPE deploy
  method, the research §4 device measurement and the negative install result
  are in `experiments/windows/unattended/`.
- `feat/v64-tpm`: merged into `main`. TPM 2.0 is gated on SeaBIOS and on
  OVMF (q35), Secure Boot is wired but not gated, and the v64 README records
  the device probes and the in-memory-state limit.
- `feat/v64-uefi`: merged into `main`; `/v64.html?uefi=1` now really selects
  OVMF and the Playwright gate checks `EFI_OK` inside the guest.
- `feat/wmi-truststore`: merged into `main`; the CLI has a named author
  keyring and `--require-trusted` on `unpack`/`boot`.
- `feat/windows-lab`: merged into `main`; `/windows.html` is a real lab page
  with media probing, boot options and shared PS/2 keyboard handling.
- `feat/snapshot-compression`: merged into `main`; gzip snapshot containers
  (`KWZIP01`) with a chunked expansion cap, used by durable suspend.
- `feat/package-release`: merged into `main`; publishable tarballs, licences,
  clean-room offline install (`pnpm check:install`) and `docs/embedding.md`.
- `feat/damage-rect`: merged into `main`; partial rectangle uploads with node
  tests, a byte-exact WebGPU gate and a moving-block benchmark.
- `feat/present-720`: merged into `main` at `303a9ab` (2026-12-04); 2D
  rectangle damage via `Canvas2dPresenter`, synthetic 720p/1080p benchmarks on
  both display paths and a browser gate for 1280×720/1920×1080 byte-exactness.
- `feat/streaming-snapshots`: merged into `main` at `2760c20`; bounded
  streaming suspend/resume (ADR-0015).
- `feat/v64-patch-set`: merged into `main` at `8ced111`; committed v64 patches
  with the non-legacy HPET fix (ADR-0014).
- `feat/x86-differential-tests`: merged into `main` at `1aab611`; differential
  instruction tester in `tests/x86-diff/`.
- `feat/trust-bundles`: merged into `main` at `4e69fb9`; `.wmi` trust bundle
  export/import and session origin checks (ADR-0017).
- `fix/shared-folder-robustness`: merged into `main` at `0399d02`; replay
  remote shared-folder changes during init and retry failed refreshes.
- `feat/guest-gl-scanout`: merged into `main` at `4945013`; page presentation
  of a guest GL client's scanout (ADR-0016).
- `research/nano11-25h2-boot`: merged into `main` at `b8f82cb`; 25H2 through
  OOBE to first logon, TSC timekeeping/RDTSC/ARAT patches and offline disk
  tools. Note: several recent merged branches still have their T3 worktrees
  under `.t3/worktrees/webmachine/`; `git branch --merged main` lists them all
  as merged, so those worktrees are safe to remove when idle.
- `research/security-audit`: merged; `docs/research/security-audit.md` is the
  read-only audit (F1–F17).
- `fix/security-findings`: merged into `main`; F1/F2/F3/F5/F7–F11/F14 closed,
  F12/F13/F15/F16/F17 remain open.
- `feat/browser-trust`: merged into `main`; per-origin IndexedDB keyring,
  signer badge/panel, `?requireTrusted=1` and an image-UI checkbox (F6).
- `feat/wmi-revocation`: key expiry, revocation tombstones and signed key
  rotation for the CLI keyring and the browser store; ADR-0013.
- `feat/multi-machine`: merged into `main`; 2–4 isolated machines with a
  guest-memory budget (`/multi.html`, `pnpm test:multi`).
- `feat/snapshot-chunks`: merged into `main`; durable snapshots are stored as
  a verified chunk manifest plus per-chunk records (ADR-0009).
- `feat/windows-readable-media`: merged into `main`; readable-media rebuild,
  structural verification and the WinPE/Setup run in
  `experiments/windows/media/`. It also caught the broken `scripts/fetch-v64.mjs`
  (`pnpm setup:v64` could not parse); the fix and a CI syntax check are in.
- `feat/architecture-visual`: merged into `main`; `docs/architecture.html` and
  the 40 s base-shell recording in `docs/demo/` (`pnpm demo:record`).
- `feat/asset-integrity`: merged into `main`; v64 verifies wasm/BIOS/OVMF/TPM
  hashes before boot, the ISO is recorded-only unless `iso.verify` is set, and
  stats report verified vs recorded.
- `feat/shared-folder-tree`: merged into `main`; nested shared folders with
  OPFS, IndexedDB fallback and durable trees (ADR-0010).
- `feat/shared-folder-sync`: merged into `main`; Web Locks serialisation for
  shared-folder mutations, reload-before-write, BroadcastChannel presence
  (`tabs`, `otherTabs`, `peerBusy`, `remoteWrites`) and the no-lock fallback;
  two-tab Playwright gate plus Node coordination tests (ADR-0010 §8).
- `feat/cross-browser-pages`: merged into `main`; Firefox and WebKit run the
  diagnostics, multi-machine and shared-folder gates; persistence has a
  2 s bound, clipboard has a visible fallback, and WebKit's OPFS failure
  falls back to IndexedDB (table above).
- `feat/v64-debian`: merged into `main`; the Debian 13 netinst reaches its
  installer language screen over serial (second non-Alpine x86 image).
- `feat/windows-install-final`: merged into `main`; persistent-storage retry
  installs Windows 10 LTSC and reaches first boot/OOBE (no NIC, so no desktop).
- `feat/v64-network`: merged into `main`; opt-in e1000 + Wisp relay gives v64
  guests public TCP (`192.168.86.100`, DHCP/DNS/HTTP measured); Windows OOBE
  enumerated the NIC but the image lacked an e1000 driver.
- `feat/windows-nic-driver`: merged into `main`; `V64BootSpec.bootOrder`
  (`cd`/`hd`) and `iso: "none"`, `/windows.html?boot=hd`, the pinned Intel
  PRO/1000 driver fetch/CD builder, and a measured Windows guest with a bound
  e1000, DHCP and real HTTP (`experiments/windows/driver/`). OOBE still loops
  on its LocalUser/appxsvc path, not the NIC.
- `feat/windows-oobe`: merged into `main`; local administrator `wm` + the
  OOBE-skip registry completed OOBE on the installed disk and the wm account
  reached an **Explorer desktop** with the NIC/HTTP still working (measured
  2026-11-30; `experiments/windows/oobe/`).
- `feat/windows-smp`: merged into `main`; two vCPUs run both APs but only
  through v64's cooperative interpreter, so no sign-in was reached in 62.6 min.
  `V64BootSpec.smpJit` now exposes `experimental_smp_jit`.
- `feat/windows-smp-jit`: merged into `main`; 2 vCPUs + `smpJit` reach the
  `wm` Explorer desktop in 16.3 min with `NUMBER_OF_PROCESSORS=2`, NIC/HTTP and
  no BSOD in 42.6 min (`experiments/windows/smp/`).


## Blockers

- **Browser D3D9 over virgl**: now **passes byte-exact** 3/3 (`fnv1a32=7a1f26c5`,
  same as llvmpipe). Without the sRGB extension hides the readback is
  linear-to-sRGB encoded (wined3d selects sRGB targets; upstream MR !12729);
  that path is recorded but is not counted. `glxinfo -B` remains unusable
  (`XGetImage`), so Wine's own `GL_RENDERER` is the evidence.
- **Windows guest / Steam**: no licensed Windows image, VMware Tools package or
  Steam account/credentials in the repository; the Steam client is proprietary
  and cannot be bundled; kernel anti-cheat is out of scope.
- **Hardware WebGPU**: measured on a second host (`shard`, Intel UHD 620):
  Chromium 159 with ANGLE/Vulkan reports `intel/gen-9`, `pnpm test:webgpu`
  passes 6/6, and the display benchmark is byte-exact. Absolute numbers differ
  from SwiftShader; both are recorded in `bench/results/`.
- **Safari**: not available on Linux and not claimed. WebKit/WPE 27.2 passes
  the four page specs (`pnpm test:webkit`: 14 passed, 2 Alpine skips) but has
  an unusable OPFS here, so its shared folder falls back to IndexedDB and its
  clipboard read-back is denied. WebKitGTK non-headless and macOS/iOS are
  unmeasured.
- **Firefox**: 159 boots the guest, runs diagnostics, two machines and the
  shared folder (`pnpm test:firefox`: 14 passed, 2 Alpine skips). Its
  `persist()` permission prompt never answers headless, so the app bounds the
  request at 2 s and boots best-effort; no page errors.
- **32-bit FEX**: `HODLL=libwow64fex.dll` selects FEX in Hangover 11.16, but
  the 32-bit FEX runtime crashes `c0000005` before the fixture runs. A newer
  FEX CI build (2611, 2026-11-27) also crashes at the same address while its
  x86-64 DLL still works, so a DLL swap is not enough; matched Wine/WoW64
  integration is needed. 32-bit works via `wowbox64.dll` (Box64).
- **Windows guest**: the v64 SDK installs and first-boots **Windows 10
  Enterprise LTSC 2021** (`10.0.19044.3324`) from the rebuilt ISO9660+Joliet
  tiny10 media on a 40 GiB `IdbDisk`: Setup partitions/formats C:, applies the
  image in **2 h 06 min**, reboots and boots the installed system (Getting
  devices ready → Getting ready → OOBE). The 5.1 GB store survived the 4 h 44
  min run only because a CDP `durableStorage` grant held
  `navigator.storage.persisted()` true; the page's own `persist()` is denied on
  a bare `127.0.0.1` origin, so the lab otherwise reports best-effort. The NIC
  blocker is solved: `boot=hd` + an Intel PRO/1000 driver CD (`experiments/
  windows/driver/`) binds `oem2.inf` to `8086:100E`, DHCPs
  `192.168.86.100/24` from `192.168.86.1` and fetches `http://example.com`
  through the Wisp relay. OOBE's own update/account phase returned to the region
  page (`[msoobe.exe] COMMIT: failed for plugin LocalUser Plugin with
  hr=0x800700490`, `StartService for appsvc failed [0x8007042C]` in
  `C:\Windows\Panther\UnattendGC\setuperr.log`), and Ctrl+Shift+F3 audit
  mode reached the logon screen without a desktop; the OOBE-skip registry plus
  a local `wm` account then produced a real Explorer desktop
  (`experiments/windows/oobe/`), so the desktop is measured, while activation
  and update completion are not. Windows 11 25H2 reached its lock screen and
  first logon on 2026-12-29 (no visible desktop claimed yet; see the verified
  rows and `experiments/windows/nano11/`). The 2-vCPU probe on that same disk
  (`experiments/windows/smp/`) ran both APs (APIC 0/1, IPIs); interpreted it
  reached no sign-in in 62.6 min, but with `smpJit` it reached the `wm` desktop
  in **16.3 min**, `NUMBER_OF_PROCESSORS=2`, NIC/HTTP working, no BSOD in
  42.6 min. Parallel vCPU workers, activation and update completion remain
  unmeasured. The earlier "Setup
  lists no disks" reading
  used unreadable media and is not established: WinPE `diskpart` and Setup's
  engine both see Disk 0 (AHCI `Started` on `mshdc.inf`, `v86 ATA HD` on
  `disk.inf`, `storahci` not bound). Method, screenshots and timings:
  `experiments/windows/media/`, `experiments/windows/driver/` and
  `experiments/windows/unattended/`. nano11 25H2 (now through OOBE to first
  logon) and the q35/async-CD retest are documented in
  `docs/research/nano11-boot.md` and `experiments/windows/nano11/`.
- **neurovoid GPU evidence**: host access is now verified from a local test
  worktree on `feat/gpu-neurovoid`. RX 9070 XT / RADV GFX1201, Mesa 26.3.1,
  Chromium 159: WebGPU adapter `amd/rdna-4`, page and offscreen canvases,
  byte-exact readback, no page errors; WebGPU gate 6/6. At 640×480 over 600
  frames: 2D reuse median/p95 0.385/0.530 ms, WebGPU 0.305/0.425 ms,
  offscreen 0.290/0.450 ms, all at 60 fps with changing hashes. Guest GL
  also passes on RX 9070 XT WebGL2 with 4096/4096 frame pixels. See
  `bench/results/2026-11-28T20-52-08Z-display-webgpu.json` and
  `bench/results/2026-11-28T20-52-08Z-host-gpu-neurovoid.json`. D3D9-over-virgl
  passes 1/1 with the same hardware renderer, HAL, `Present=S_OK` and
  reference hash `7a1f26c5` (existing Mesa overrides). An initial Playwright
  artifact collision is recorded; the unchanged rerun with isolated artifacts
  passes. Build, typecheck and 45 Node integration tests also pass.
- Architectural constraints remain: no native virtualization extensions, no
  unrestricted TCP, no arbitrary host code generation.

## Documentation pass — 2026-11-30

Docs-only sweep (no product code, tests or package manifests changed), branch
`docs/truth-pass` based on `10c309c`:

- `docs/architecture.html` now covers the v64 1–8 CPU option and the measured
  2-vCPU Windows desktop (`smpJit`), OVMF/TPM/Secure Boot status, opt-in
  e1000+Wisp networking, the Windows 10 LTSC install/first boot/NIC/desktop
  (stripped, no activation), compressed and chunked snapshots, both trust
  stores, diagnostics, `/multi.html`, shared-folder trees/OPFS/Web Locks, and
  packaging/embedding. Stale “no network / one CPU / no Windows / browser
  keyring planned / OPFS planned” claims were removed or relabelled, and the
  v64 timing row was updated to the committed `demo.json` at `10c309c`.
- README, ARCHITECTURE, ROADMAP, `docs/windows-install.md`,
  `docs/decisions/0011-v64-wisp-networking.md`, `packages/runtime/README.md`
  and `packages/v64/README.md` had the same stale claims corrected; the
  `windows-install.md` “no 2-vCPU desktop” paragraph contradicted the measured
  result and was rewritten.
- Fixed three broken anchors in
  `experiments/windows/{media,unattended}/README.md` and checked every relative
  link and heading anchor.

Not verified, left open rather than guessed: the Playwright browser chunk
timings (10.35 MB / 113.8 ms) come from a test run that writes no JSON report,
so the architecture page cites the committed `bench/results` snapshot reports
instead; the refreshed `/v64.html` boot is one committed JSON, not a
distribution; Safari, a 2-vCPU stability matrix, Windows activation/update
completion, `parallel: true` vCPU workers and registry publication remain
unmeasured.

## How to resume

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm exec playwright install chromium   # once
pnpm setup                              # optional Alpine image
JOBS=4 scripts/build-android-kernel.sh  # Android-feature wasm kernel + probe (kernel-only)
pnpm setup:debian                       # optional Debian image (GL/Wine gates)
pnpm test:browser
pnpm test:firefox                       # optional: Firefox boot/input/snapshot gate
pnpm test:webkit                        # optional: WebKit/WPE gate
pnpm test:cross-browser                 # both engines (32 tests, ~1.3 min;
                                        # 4 skips need the Alpine image)
pnpm test:v64-network                   # v64 e1000 + Wisp: DHCP/DNS/HTTP
pnpm test:v64-debian                    # Debian 13 installer screen (optional ISO)
pnpm test:v64-tpm                       # TPM 2.0 on SeaBIOS (optional -- --tpm assets)
pnpm check:syntax                       # parse-check scripts and experiments
pnpm test:gl                            # optional browser GL/virgl gate
# hardware GPU: set WM_WEBGPU_ARGS=--enable-unsafe-webgpu,--enable-features=Vulkan,--use-angle=vulkan
# (plus the host's Vulkan ICD) and rerun test:webgpu, test:gl or bench:display
# RX 9070 XT (neurovoid): same commands with the RADV ICD; for D3D9-on-hardware-virgl
#   WM_D3D9_PROFILE=/home/mel/wm-profiles/d3d9-hw WM_WEBGPU_ARGS=... pnpm test:d3d9-virgl
#   (persistent profiles belong on the host disk, not /tmp tmpfs)
pnpm test:fex --fresh --disk 8          # Wine x86-64 ARM64EC/FEX gate
pnpm test:wine32 --fresh --disk 8       # 32-bit Hangover/WoW64 gate
pnpm test:d3d9 --reuse --disk 8         # wined3d D3D9 frame (llvmpipe)
pnpm test:d3d9-virgl                    # D3D9 over browser virgl (persistent profile, ~40 s warm)
pnpm test:wine                          # ~10 min first run; needs network
node experiments/windows/driver/fetch-driver.mjs   # pinned Intel e1000 driver CAB
pnpm bench
pnpm demo:record                        # docs/demo/ WebM + poster (ffmpeg)
```

Then pick the first unchecked item in `ROADMAP.md` and update this file with
measured results.
