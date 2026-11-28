# Unkernel: engineering evaluation as the initial WebMachine backend

Status: research report, 2026-11-28. Not an ADR. Companion to
`docs/decisions/0001-unkernel-initial-backend.md`.

Upstream: <https://github.com/pithings/unkernel> · npm: `unkernel`
· MIT SDK + GPL-2.0 kernel wasm.

## Scope and method

Everything below is either marked **[measured]** (I ran it in this
environment and quote the output), **[code]** (read from the source or from
the published `.d.mts` types) or **[docs]** (upstream prose only). Where docs
and code disagree I say so and follow the code.

Artifacts examined:

| Artifact | Identity |
| --- | --- |
| Source clone | `/tmp/opencode/research/unkernel`, shallow, HEAD `bc6e5ba6a06f6fd729a240d8774ec84c8e8dca66` (2026-11-27 23:44 UTC) |
| Published package | `unkernel@0.2.0-261127-3b71fa5` (npm `latest`, installed into `/tmp/opencode/unkernel-probe`) |
| Release | `v0.2.0-261127-3b71fa5` → commit `3b71fa5637821e8db851a5cd63a7899c9eefe0c3` (2026-11-27 15:35 UTC) |
| Host | Ubuntu 24.04-class VM, Node v24.22.2 (JSPI present), Chromium 158.0.8127.18 (Playwright 1.65), clang 21.1.8, Zig 0.16.0 (installed via mise for this report) |
| WebMachine tree | commit `fe61a62` (2026-11-28 10:41 UTC) plus uncommitted work by parallel agents; wrapper statements are about that snapshot |

> **Version caveat.** The clone is 8 hours *newer* than the published tag, and
> the repository's `package.json` says `0.2.0` even though no such version is
> published (`npm install unkernel@0.2.0` fails with `ETARGET`; the registry
> has only commit-stamped prereleases, latest `0.2.0-261127-3b71fa5`). API
> quotes below come from the clone and were cross-checked against
> `dist/_chunks/index.d.mts`, `dist/node.d.mts` and `dist/web.d.mts` of the
> published tarball for the whole public surface (`createKernel`,
> `CreateKernelOptions`, `KernelHandle`, disk/mount/vsock/shm/snapshot
> exports). I found no top-level mismatch, but treat post-tag clone files as
> "next release", not "what we ship".

---

## 1. Architecture: what `unkernel.wasm` actually is

### 1.1 The split

Unkernel is not a PC emulator. It is **Linux compiled to wasm** plus a
**user-mode CPU emulator linked into the kernel**:

| Layer | Execution | Evidence |
| --- | --- | --- |
| Kernel: syscalls, scheduler, MMU/page tables, signals, `fork`, ext4, overlayfs, tmpfs, 9p, TCP/IP, cgroups, namespaces, virtio | **native wasm** (compiled from Linux 7.3.4 + `arch/wasm`) | `uname -a` → `Linux unkernel 7.3.4+ … aarch64` [measured]; `README.md` "How it works"; `.agents/kernel.md` |
| User programs | **emulated AArch64 EL0** by kwemu (Zig), decoded-block interpreter + wasm JIT tier | `include/kw_emu.h`; `.agents/kwemu.md`; `build.zig` |
| Devices | paravirtual `kw*` drivers calling wasm imports on the JS host | `js/core/kernel.ts` header; import list below [measured] |
| Task switching / blocking | **JSPI** (`WebAssembly.Suspending` / `promising`) | `js/core/kernel.ts`; `js/core/instance.ts` |

The kernel is a single wasm module (one instance per CPU). The bundle the npm
package ships is `vmlinux32.wasm` — the same module after Binaryen
`--memory64-lowering` — wrapped with a base initramfs, a command line, a data
disk template and an SMP patch in wasm custom sections.

**[measured]** Custom sections of the shipped `unkernel.wasm`
(11,328,192 bytes):

```
name (405006 bytes)
producers (92 bytes)
target_features (132 bytes)
unkernel.initrd (1562712 bytes)
unkernel.cmdline (25 bytes)         "console=hvc0 rdinit=/init"
unkernel.datadisk (17542 bytes)     gzipped kwsparse ext4 template
unkernel.kernel.smp.kwpatch (1460462 bytes)
```

**[measured]** Import surface (56 imports):

```
env                    1   memory
unkernel              42   wasm_switch_to, wasm_snapshot_point, wasm_dump_stacktrace,
                            wasm_driver_{fb,virtio,console_size,block,shm,net,input,sound,vsock}_*,
                            kw_host_jit_{caps,free,compile}
wasi_snapshot_preview1 13   random_get, clock_time_get, proc_exit, fd_write, fd_read,
                            poll_oneoff, sched_yield, args_sizes_get, args_get,
                            fd_prestat_get, path_open, fd_close, fd_filestat_get
```

So the host contract is: one `WebAssembly.Memory` (imported), a WASI
preview-1 subset for early boot/initrd, and a device + JIT + scheduler ABI in
module `unkernel`. Every non-suspending import must return synchronously
(`js/core/kernel.ts` header). `moduleIsMemory64()` reads the linker's
`target_features` section to decide whether to import a 64-bit memory; the
shipped bundle reports **false** [measured].

### 1.2 Syscall path

Guest `SVC #imm` does not trap into an emulated kernel mode. kwemu stops the
run loop and returns to the Linux kernel, which handles the syscall as native
wasm:

```c
KW_EV_SYSCALL = 1,  /* SVC #imm (any imm); pc already past it; the
                       number is in x8, the arguments in x0..x5 */
```
— `include/kw_emu.h`

`README.md`: "When a program makes a syscall, kwemu returns to the kernel,
which handles it as native wasm. There is no emulated trap and no emulated
kernel mode in between." The kernel calls `kw_run(cpu, regs)` for a slice
(`KW_SLICE` 200000 instructions, `KW_YIELD_NS` 20 ms, in
`arch/wasm/kernel/traps.c`), gets an event (`BUDGET`, `SYSCALL`, `FAULT`,
`ILLEGAL`, `BREAKPOINT`, `MISALIGNED`, `INTERRUPT`) and dispatches it through
the **arm64 syscall table** (`arch/wasm/kernel/Makefile.syscalls`,
`syscall_table.c`) with arm64 uapi headers, arm64 signal frames and
`[sigpage]` (`arch/wasm/kernel/signal.c`, `arch/wasm/mm/sigpage.c`). This is
why `fork`, COW, `mmap`, threads and signals behave like Linux: the kernel
code is real.

### 1.3 MMU

Real page tables, not a software address-space hack:

- Sv48 layout, 4 KiB pages, 4 levels, 512 entries, 8-byte PTEs, leaves only
  at the last level (no huge pages); `U=1` required for user access
  (`include/kw_emu.h`).
- kwemu walks the tables straight out of linear memory and caches fully
  permitted translations in per-CPU TLBs (1024-entry direct-mapped read and
  write TLBs, `.agents/kwemu.md`).
- kwemu **never writes a PTE**: `A=0`, or `D=0` on a store, raises
  `KW_EV_FAULT`, and the kernel sets the bits or takes `handle_mm_fault`
  (fast path like Svadu). TLB maintenance is explicit:
  `kw_flush_tlb_all/range`, `kw_set_pgd`, `kw_clear_reservation`.
- Self-modifying code and kernel-written code are tracked with generation
  counters; flushes/`IC IVAU` retire generations (`.agents/kwemu.md`,
  "Coherence").

### 1.4 The emulator and its JIT

- Guest ISA: **AArch64 EL0, ARMv8.0-A + FP/AdvSIMD**, optional AES, PMULL,
  SHA1/SHA2/SHA512/SHA3, CRC32, LSE atomics (`KW_ISA_*`); no SVE, PAC or MTE
  (encodings run as NOPs). Anything unimplemented raises `KW_EV_ILLEGAL`
  (`include/kw_emu.h`).
- `struct kw_cpu` is **9 MiB** (`KW_CPU_SIZE`), statically reserved out of
  guest RAM, holding TLBs, the decoded-block cache and a 448K-op arena
  (7 MiB) — so every CPU costs ~9 MiB of guest memory.
- Decoding: up to 64 instructions per block inside one page, 2-way 32K block
  table, superblocks with side exits.
- JIT: hot blocks (default threshold **2^17 = 131,072 retired instructions**)
  are translated to wasm modules at run time through
  `unkernel.kw_host_jit_{caps,compile,free}`; modules use MVP + memory64 and
  fixed-width SIMD when the host has it; 1024 stub slots, 32 KiB emit buffer,
  regions of up to 16 blocks (`build.zig`, `.agents/kwemu.md`). JIT output is
  validated bit-for-bit against the interpreter by upstream tests.
- **[measured]** JIT is active in the shipped bundle: after a few `exec`s,
  `stats().jit = {enabled: true, requested: true, compiled: 3, live: 3,
  bytes: 27048, compileMs: 1.43}`.

### 1.5 SMP

One wasm **instance per CPU on one shared memory**, each in its own thread,
each with its own `kw_cpu`; CPU 0 owns the devices and starts the others via
the `wasm_cpu_start` import; IPIs are atomic bits in `wasm_host_irqs`;
idle waits use `Atomics.waitAsync` (`js/core/kernel.ts` header,
`.agents/kernel/smp.md`). Consequences:

- Requires `SharedArrayBuffer` and threads: **cross-origin isolated page +
  `worker: true`** in browsers, or Node. A browser main thread may not block
  in `memory.atomic.wait32`, which is why CPU 0 must live in a worker
  (`js/web/cpu.ts`, `webCpuBlocker()`).
- The npm bundle is a **UP** kernel plus an SMP patch in a custom section; the
  SDK patches the bytes at load when `cpus > 1`
  (`loadKernelModule(..., { smp: true })`, `js/core/kpatch.ts`), which means
  no streaming compile for SMP boots.
- **[measured]** Node `cpus: 2` → `stats().cpus === 2`, `nproc` = 2,
  `uname` banner contains `SMP`; boot 226 ms.
- **[measured]** Chromium, isolated page + `worker: true` + `cpus: 2` →
  `cpus: 2`, `nproc` 2, boot 293 ms. Without isolation, SMP silently
  degrades to 1 CPU (documented: `whyNoCpus` gives a reason and the kernel
  gets one CPU).

### 1.6 Devices and the 9p/vsock control plane

Drivers: `hvc_wasm` (console), `kwblk` (block), `kwnet` (paravirtual NIC,
Linux TCP/IP with DHCP/DNS), `kwfb` (XRGB8888 framebuffer), `kwinput`
(evdev keyboard/mouse/tablet), `kwsnd` (ALSA + `/dev/dsp` playback),
`kwvsock` (AF_VSOCK), `kwshm` (shared memory), `kwvirtio` (+ virtio-gpu)
(`.agents/kernel.md` table).

All host-side control beyond the console runs over **vsock** (guest CID 3,
host CID 2):

| Port | Service |
| --- | --- |
| 564 | 9p server for `mounts` (`js/core/9p.ts:64`) |
| 1018 | Vulkan renderer (`js/core/vk.ts`) |
| 1019 | virgl/GL renderer (`js/core/gl.ts:54`) |
| 1020 | host commands (`js/core/commands.ts:39`) |
| 1022 | `kwtty`: exec/spawn/attach/connect (`js/core/tty.ts:73`) |
| 1024 | VA-API decoder (`js/core/va.ts:43`) |

`exec`/`spawn` are therefore **not** a kernel feature: they are `kwtty` (a
guest program from the base layer) plus a framed protocol over vsock. A guest
image without the kw layer loses `exec`, `spawn`, `connect`, `mounts`.

### 1.7 Boot sequence

1. Host compiles the module (streaming when possible), allocates/imports the
   memory, instantiates.
2. The kernel's `arch/wasm` entry sets up the flat vmalloc mapping, parses
   the command line, unpacks the initramfs, initialises kwemu per CPU
   (`kw_cpu_init`, ABI check `KW_ABI_VERSION` = 4), mounts rootfs.
3. `/init` (base) or the distro's `/sbin/init` (when `distro` is attached as
   read-only `/dev/wda` under an overlay) runs.
4. `kwtty` starts; the SDK's mounts/commands are applied; `exec` works.

**[measured]** Kernel log reaches `Run /init as init process` at t=0.038 s;
`createKernel()` resolves at 68–73 ms (Node, base shell, 512 MiB), and at
91–140 ms in Chromium including the 11 MB fetch from localhost.

---

## 2. SDK API surface (exact)

### 2.1 Entries and exports

`package.json` exports: `.` (conditional node/web), `./node`, `./web`,
`./unkernel.wasm`, `./virgl.mjs`, `./virgl.wasm`, `./kwvk-naga.wasm`,
`./package.json`. One dependency-free runtime; Node ≥ 24; `"type": "module"`.

```ts
// js/node.ts / js/web.ts
export function createKernel(opts: CreateKernelOptions & { worker: true }): Promise<WorkerKernel>;
export function createKernel(opts?: CreateKernelOptions & { worker?: false }): Promise<KernelInstance>;
export function createKernel(opts?: CreateKernelOptions & WorkerOption): Promise<KernelHandle>;
```

Both entries re-export `./core/index.ts` (the universal surface). Node adds
`FileDisk`, `FileBase`, `openDisk`, `openDistroDisk`,
`createImageFromKwsparse`, `fetchDistro`, `nodeFs`, `directBackend`,
`serveWasiPrograms`. Web adds `IdbStore`, `openHttpDisk`, `resetHttpDisk`,
`openDataDisk`, `importDataDisk`, `resetDataDisk`, `dataDiskStore`,
`openDistroDisk`, `autoMemoryMiB`, `DEFAULT_MEMORY_FALLBACK_MIB`,
`createAudioOut`, `webCpuBlocker`, `serveWasiPrograms`.

### 2.2 `CreateKernelOptions`

Verbatim key set of the published types (all optional):

```ts
restore? kernel? initrd? cmdline? memoryMiB? memoryFallbackMiB?
disks? distro? net? onDiskError? jit? cpus? display? onDisplay? onInput?
sound? vsock? shm? gpu? gpuBackend? mounts? commands? gl? vk? va?
consoleSize? onOutput? log? onProgress? signal? profile? consoleRing? flushOutput?
// WorkerOption:
worker? compileInWorker? shared? transferRestore?
```

Semantics that matter for WebMachine (quoted/condensed from
`js/core/instance.ts`):

- `kernel`: URL (path / `file:` on Node), bytes, `Response` or
  `WebAssembly.Module`. Default: bundled `unkernel.wasm` next to the entry.
- `distro`: erofs/ext4 image, attached **read-only as the first disk**
  (`/dev/wda`) for the bundled initramfs, which mounts it under an overlay
  and runs `/sbin/init`. Without it, the base shell. Types:
  `string | URL | DiskSpec | BlockDevice`.
- `memoryMiB`: default **2048** on Node; on the web `autoMemoryMiB()`
  (deviceMemory-based: 96/256/512/2048 MiB; 512 on phones).
  `memoryFallbackMiB`: web defaults `[1024,512,384,256,192,128,96,64]`;
  none on Node. Memory is **fixed for the run**.
- `jit`: default true. `cpus`: default 1; UP kernel ignores it with a log.
- `vsock`: default **true**; `false` disables `exec`, `spawn`, `mounts`,
  `connect`, `commands` (they reject with `PtyError ENODEV`).
- `worker: true` returns a `WorkerKernel`; disks/net must be **specs**;
  `vsock.raw` is inline-only (`checkWorkerOptions`).
- `restore`: resume a `KernelSnapshot`; `initrd`/`cmdline` ignored; same
  kernel build, memory size/type, CPU count and unchanged disks/devices.
- `onOutput`, `log`, `onProgress`, `signal` (abort stops the kernel).

### 2.3 `KernelHandle` (the stable surface; `KernelInstance` and `WorkerKernel` both implement it)

```ts
readonly cmdline: string;
readonly distro: DistroInfo | undefined;
readonly exited: Promise<ExitResult>;        // {code,reason,kind}, kind: halt|panic|trap|fatal|stopped
readonly output: ReadableStream<Uint8Array>; // replay last 1 MiB, then live
onOutput(listener: (bytes: Uint8Array) => void): () => void;
write(data: Uint8Array | string): void;
readonly input: WritableStream<Uint8Array | string>;
resize(cols: number, rows: number): void;    // SIGWINCH
sync(opts?: { timeout?: number }): Promise<boolean>;
stop(res?: { code?: number; reason?: string }): Promise<ExitResult>;
snapshot(opts?: SnapshotOptions): Promise<KernelSnapshot>;
stats(): InstanceStats;
profile(): Promise<ProfileReport | undefined>;
readonly memoryMiB: number;
readonly memory64: boolean;
readonly display: { readonly mode: DisplayMode | null } | undefined;
updateDisplaySize(size?: DisplaySize): void;
readonly evdev: Evdev | undefined;
frame(out?: Uint8ClampedArray): DisplayFrame | null;      // RGBA
readFrame(out?: Uint8ClampedArray): Promise<DisplayFrame | null>;
readonly sound: { readonly state: SoundState; readonly playing: boolean } | undefined;
readonly vsock: Vsock | undefined;
spawn(file: string | undefined, args: readonly string[] | undefined, opts: PipeOptions): Promise<Subprocess>;
spawn(file?: string, args?: readonly string[], opts?: PtyOptions): Promise<Pty>;
attach(session: string | TtySessionSnapshot, opts?: AttachOptions): Promise<Pty>;
exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
connect(port: number, opts?: ConnectOptions): Promise<GuestSocket>;
fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
mount(path: string, fs: FsSource, opts?: MountOptions): Promise<Mount>;
readonly mounts: ReadonlyMap<string, Mount>;
addCommand(name: string, handler: HostCommand, opts?: { timeout?: number }): Promise<void>;
removeCommand(name: string, opts?: { timeout?: number }): Promise<void>;
readonly commands: ReadonlyMap<string, HostCommand>;
readonly shm: Shm | undefined;
readonly transport: "inline" | "messages" | "shared";
readonly gl: GlHost | undefined; readonly vk: VkHost | undefined; readonly va: VaHost | undefined;
```

`InstanceStats` = `{switches, idles, yields, uptimeMs, cpus, compileMs,
block, net?, jit, jitCpus?, kwemu?, kwemuCpus?, display?, evdev?, sound?,
vsock?, shm?, gpu?}`.

`ExecResult<T>` = `{stdout, stderr, exitCode: number | null, signal: number |
null}`; a non-zero exit **resolves**. `ExecOptions` adds `input`, `encoding`,
`maxBuffer` (default 64 MiB, then `ENOBUFS`), `signal`; `SpawnOptions` adds
`cwd`, `user` (name or uid; default `user`/1000 on distros, root on the base
shell), `env`, `port`, `timeout`.

`Pty`: `pid, pts, cols, rows, exitCode, version, features, sessionId,
output: ReadableStream, write(), resize(), kill(), close(),
ended: Promise<PtyEnd>, [Symbol.asyncDispose]`; `PtyEnd` is
`{type:"exit"|"signal"|"closed"|"lost", ...}`. `Subprocess`: `stdin`,
`stdout`, `stderr`, `pid`, `kill()`, `ended`.

### 2.4 Console

`vm.onOutput` is the callback form of `vm.output`; `vm.write` feeds the
console (hvc) and `"\n"`/`"\r"` is Enter; `vm.resize` sends SIGWINCH. With SMP
all CPUs write into one shared ring (`js/core/console-ring.ts`). `output`
queues without limit, so keep consuming it or use `onOutput`.
`ConsoleRouter` separates kernel log lines (`onKernelLine`) from user output.

### 2.5 Disks

```ts
// js/node/disk.ts
export function openDisk(spec: string, { snapshot = false, readOnly = false }: OpenDiskOptions = {}): Promise<BlockDevice>;
export async function openDistroDisk(src: string, { prefetch, log }: { prefetch?: number | false; log?: (msg: string) => void } = {}): Promise<DistroDisk>;
export async function createImageFromKwsparse(path: string, bytes: Uint8Array | ArrayBuffer): Promise<{ size: number; blocks: number }>;

// js/web/disk.ts
export async function openHttpDisk(url: string, { name = url, persist = true, chunkSize, log, onError }: HttpDiskOptions = {}): Promise<CowDisk>;
export async function resetHttpDisk(name: string): Promise<void>;
export async function openDistroDisk(url: string, { chunkSize, prefetch, log } = {}): Promise<DistroDisk>;
export async function openDataDisk({ name = "kwdata", version = "v1", template, mode = "persistent", snapshotLimit = 64 * 1048576, size, log, onError }: OpenDataDiskOptions): Promise<CowDisk>;
export async function importDataDisk(bytes, { name, version, size, log } = {}): Promise<{ size: number; blocks: number }>;
export async function resetDataDisk({ name, version } = {}): Promise<void>;
export class IdbStore implements OverlayStore { /* database "kwdisk:<name>" */ }
```

Disk specs (worker-safe, `js/core/devices.ts`):

```ts
type DiskSpec =
  | { kind: "file"; path: string; readOnly?: boolean; snapshot?: boolean; v?: number; optional?: boolean }   // Node
  | { kind: "http"; url: string; chunkSize?: number; persist?: string; readOnly?: boolean; prefetch?: number | false }
  | { kind: "data"; template: Uint8Array | "bundled"; mode?: "persistent" | "snapshot"; name?: string; version?: string; snapshotLimit?: number; size?: number };
```

Custom disks implement:

```ts
interface BlockDevice {
  size: number; flags?: number; readOnly?: boolean; blockSize?: number;
  read(off: number, views: Uint8Array[]): MaybePromise<void>;
  write(off: number, views: Uint8Array[]): MaybePromise<unknown>;
  flush?(): MaybePromise<unknown>; discard?(off, len); writeZeroes?(off, len);
  readonly persistent?: boolean;
  readonly flushSeq?: number; whenFlushed?(after: number): Promise<void>;
  readonly saving?: Promise<void> | null;
  snapshotState?(): DiskSnapshotState;
  snapshotSeal?(): { state: DiskSnapshotState; done: Promise<void> };
}
```

`HttpBase`: range requests, default 256 KiB chunks, 4 MiB max request,
read-ahead/background prefetch driven by the image's distro header,
`strict` mode binding every range to the size+ETag seen at open.

### 2.6 Mounts

```ts
type FsSource = Fs | FsTree;
type MountsOption = Record<string, FsSource | { fs: FsSource; readOnly?: boolean; timeout?: number; requestTimeout?: number }>;
interface Mount { readonly path: string; readonly mounted: boolean; readonly stats: MountStats; unmount(opts?): Promise<void>; }
```

A tree is `{ name: string | Uint8Array | (() => FsTreeFile) | nested }`;
`MemoryFs` has `writeFile/readFile/readText/mkdirp/readdir/remove/onChange`;
`nodeFs(dir)` serves a host directory (Node only); or implement `Fs`
(`getattr`, `readdir`, `open`, optional mutators). Served over **9p on vsock
port 564** by `kw9p`; guest writes reach the host synchronously per request;
host changes appear in the guest within ~1 s (`cache=readahead`,
`metatimeout=1000`). Mounts require vsock and the kw layer.

**[measured]** `mounts: { "/mnt/host": {hello.txt:"hi-from-tree", dir:{…}},
"/mnt/mem": mem }` → `cat` works, `mount` shows
`kw9p:fs1 on /mnt/host type 9p (rw,…,msize=131072,trans=fd)`, a guest write
appears in `MemoryFs.readText()`.

### 2.7 vsock

```ts
const listener = vm.vsock.listen(5000);          // guest connects to CID 2:5000
const conn = await listener.accept();            // or onConnection callback
conn.readable / conn.writable; conn.close(); conn.reset();

const c = await vm.vsock.connect(6000);          // guest listener on CID 3:6000
const sock = await vm.connect(8000);             // TCP to guest 127.0.0.1:8000 through kwtty
const res = await vm.fetch("http://localhost:8000/");
```

Byte streams with credit-based flow control and half-close. `vm.connect`
resolves only after the guest connected (`ECONNREFUSED` otherwise).
**[measured]** `echo hello-vsock | kwbox vsock connect 5000` → host received
`"hello-vsock\n"`. Note: read/accept concurrently with `exec`, or the guest
blocks on credit while `exec` waits for it to exit (I hit this deadlock in a
first probe).

### 2.8 shm

```ts
const vm = await createKernel({ shm: true });
const f = await vm.shm.open("output");     // /dev/shm/output, guest-created
const bytes = await f.read();              // copy
const views = f.views();                   // zero-copy until you await/return
const g = await vm.shm.create("input", 1 << 20);
await g.write(0, data);
const h = await vm.shm.openId(id);         // memfd exported via /dev/kwshm
```

`ShmFile`: `id, name, origin, size, pages, writable, generation, read(),
readSync(), views(), write(), refresh(), close()`. In-place only when
`shm.inPlace` (inline, or worker + shared memory). `/dev/shm` exists after the
guest's init mounts it, so wait for the guest (an `exec()` does).
**[measured]** host→guest `/dev/shm/input` and guest→host `/dev/shm/output`
both work, `inPlace: true` inline.

### 2.9 Display, input, sound

```ts
const vm = await createKernel({ display: { width: 800, height: 600 }, onDisplay: (mode) => …, sound: { onChunk } });
const frame = vm.frame();                 // {width,height,data: Uint8ClampedArray} RGBA or null
vm.evdev.key(code, true);                 // + button/move/wheel/moveTo, keyboardOpen/mouseOpen
vm.sound.state / .playing;
```

`display: true` = 640×480; kwfb caps at ~1 M pixels; `gpu: true` adds
virtio-gpu (2D KMS, or 3D with `gl`), and its scanout overrides `/dev/fb0` in
`frame()`. `gl`/`vk`/`va` are browser-only (WebGL2 / WebGPU / WebCodecs) and
ignored with a log in Node.

### 2.10 Snapshots

```ts
const snap: KernelSnapshot = await vm.snapshot({ stop: true });
const bytes: Uint8Array = encodeSnapshot(snap);   // compact, versioned
const snap2 = decodeSnapshot(bytes);
const vm2 = await createKernel({ restore: snap2, disks: sameDisks });
```

`SnapshotOptions`: `stop`, `commit(snapshot, signal)`, `commitTimeoutMs`
(default 30 s awake time), `hold`, `dropCaches` (default true with
`stop`/`commit`). Snapshot contents: fingerprint (kernel banner), `cpus`,
`memory64`, full `memory` (free pages zeroed; ≥ 2 GiB shared), `monotonicMs`,
`consoleSize`, pending `input`, `disks` (identity + write generation),
`devices` (display/input/sound/vsock/shm/network MAC/gpu), `ttys`
(detachable sessions). **Disks are not copied**; restore refuses changed
disks. vsock sessions and TCP connections do not survive (guest ends reset);
detachable `spawn(..., {detachable:true})` sessions do, via `attach()`.

### 2.11 Support checks

```ts
export interface SupportReport { ok: boolean; wasm: boolean; bigint: boolean; jspi: boolean; memory64: boolean; problems: string[]; }
export async function checkJspi(timeoutMs = 5000): Promise<{ ok: boolean; why?: string }>;
export async function checkSupport(): Promise<SupportReport>;
```

`checkJspi` is a real suspend/resume round trip on a tiny module, not UA
sniffing. `ok` = wasm + BigInt + working JSPI; `memory64` is informational for
the lowered build. `createKernelOn` hard-fails with
`BootError("support", "This engine has no JSPI …")`.

### 2.12 Gotchas found while probing

- **`loadKernelModule()` does not read `file:` URLs.** It is the universal
  loader and has no platform `readFile` hook, so
  `loadKernelModule(bundledKernelUrl)` fails:
  `BootError: Network error fetching file:///…/unkernel.wasm: fetch failed`
  (cause `Error: not implemented... yet...`). Pass bytes or use
  `createKernel({ kernel: path })`, which goes through the platform.
- Node-only TypeScript projects need `"lib": ["dom"]` or `skipLibCheck`,
  because the shipped `.d.mts` reference DOM `WebAssembly` types.
- One kernel per thread; `stop()` is not a clean shutdown (prefer guest
  `poweroff`); `output` is single-consumer (tee it).
- Doc drift exists: `js/core/instance.ts` describes the Vulkan port as 1021,
  `js/core/vk.ts` exports `VK_PORT = 1018`.

---

## 3. Browser requirements

### 3.1 JSPI (hard requirement)

| Browser | Documented status | Implemented check |
| --- | --- | --- |
| Chrome / Edge 137+ (desktop, Android) | works | `checkJspi()` functional test |
| Firefox 153+ | works | same |
| Safari 27+ (macOS), iOS/iPadOS 27 | works | same |
| anything without JSPI | page reports what is missing | `BootError("support")` |

**[measured]** Chromium 158: `checkSupport()` →
`{"ok":true,"wasm":true,"bigint":true,"jspi":true,"memory64":true,"problems":[]}`.
Node 24.22.2 has `WebAssembly.Suspending/promising`. Firefox and Safari were
**not** tested here (not installed); their status is upstream documentation
only.

JSPI cannot be polyfilled. This is the single largest compatibility gate.

### 3.2 Cross-origin isolation, SharedArrayBuffer, workers

**[measured]** in Chromium (headless), with the same page code:

| Page | COOP/COEP | `worker` | `cpus` | `transport` | Result |
| --- | --- | --- | --- | --- | --- |
| `/` | yes | false | 1 | `inline` | boots, `BROWSER_OK`, halt 0 |
| `/` | **no** | false | 1 | `inline` | boots, `BROWSER_OK`, halt 0 |
| `/?worker=1` | yes | true | 1 | `shared` | boots, `exec` works |
| `/?worker=1` | **no** | true | 1 | `messages` | boots, `exec` works |
| `/?worker=1&cpus=2` | yes | true | 2 | `shared` | boots, `nproc` 2, SMP banner |

Conclusions (measured unless marked):

- **Boot does not require isolation.** COOP/COEP are only needed for
  `SharedArrayBuffer`, which enables the zero-copy shared transport and SMP.
- Without isolation, worker mode still runs with the `messages` transport
  (up to ~20 ms latency while the guest is busy).
- SMP in a browser requires both isolation **and** `worker: true`.
- Upstream's own page and our Vite config send
  `Cross-Origin-Opener-Policy: same-origin` +
  `Cross-Origin-Embedder-Policy: require-corp`; the consequence is that every
  cross-origin subresource (distro images, fonts, iframes) must be CORS/CORP
  clean. `Cross-Origin-Resource-Policy: cross-origin` on the image server is
  the minimum.
- The SDK's workers are **Blob URLs** inlined into `web.mjs`
  (`new Worker(inlineWorkerUrl("/*unkernel-worker:web*/…"))`), so a CSP must
  allow `worker-src blob:` (and `script-src 'wasm-unsafe-eval'` for
  `WebAssembly.compile`, including the runtime JIT). Upstream's dev server
  sets COOP/COEP on worker scripts too. CSP behavior was **not** tested here
  (my probe server sent no CSP).
- Vite: keep `unkernel` out of the dependency optimizer
  (`optimizeDeps.exclude: ["unkernel"]`) so its
  `new URL("./unkernel.wasm", import.meta.url)` stays a static asset
  reference; `worker: { format: "es" }`.

### 3.3 Memory

- Node default **2048 MiB**; **[measured]** boots with
  `MemTotal: 2054540 kB`, 112 ms.
- Web default `autoMemoryMiB()`: `deviceMemory` ≤ 1 → 96, ≤ 2 → 256, ≤ 4 or
  mobile → 512, else 2048; no `deviceMemory` → 512 on phones, else 2048.
- Fallback ladder on the web: `[1024,512,384,256,192,128,96,64]`.
- Memory is allocated once and fixed; `memoryFallbackMiB` is tried in order
  if allocation fails. Each SMP CPU adds ~9 MiB of guest RAM for `kw_cpu`.
- **[measured]** 512 MiB request → kernel reports
  `Memory: 503360K/524224K available`, of which 20,288K is reserved
  (including the 9.5 MiB `kw_cpu` bss).

### 3.4 Boot artifacts and sizes

| Artifact | Bytes | Notes |
| --- | --- | --- |
| `dist/unkernel.wasm` | 11,328,192 (10.8 MiB) | kernel + base initramfs + cmdline + data-disk template + SMP patch |
| release `unkernel.wasm.gz` | 4,421,574 (4.2 MiB) | loader gunzips by magic bytes |
| npm package unpacked | 15,534,211 | 21 files, no source |
| base initramfs (inside wasm) | 1,562,712 | busybox-static + kw layer |
| data-disk template (inside wasm) | 17,542 | gzipped kwsparse; 4 GiB ext4, 547 blocks |
| SMP patch (inside wasm) | 1,460,462 | applied only when `cpus > 1` |
| `alpine.erofs` (release) | 4,046,848 (3.9 MiB) | Alpine 3.24.4 |
| `debian.erofs` (release) | 77,819,904 (74.2 MiB) | Debian 13 |
| `virgl.wasm` / `kwvk-naga.wasm` | 487,639 / 1,390,516 | only with `gl` / `vk` |

### 3.5 Is a distro image required?

**No.** `createKernel()` with no `distro` boots the **base shell**: Alpine's
static BusyBox plus the kw tools (`kwtty`, `kw9p`, `kwvsock`, `kwshm`,
`kwbox`, `kwcmd`, `kwwasi`), with `/init`, `/usr/bin/kwbox`, and the
`/kw/layer` overlay. **[measured]** prompt:

```
unkernel base shell (base-1790052c697a11d3): no distro image (no disk labelled kwroot)
base ~ # uname -a; echo PROBE_OK
Linux unkernel 7.3.4+ #61333373f687 Tue Nov 24 17:43:08 UTC 2026 aarch64 Linux
PROBE_OK
```

What the base shell does **not** have: a package manager, compilers, a full
`/usr`, or distribution init. For "run Node/Python/apt/apk", a distro image is
required. **[measured]** Alpine boot: `fetchDistro("alpine")` 912 ms (download
once, 3.9 MiB, SHA-256 verified), boot 76 ms, `cat /etc/alpine-release` →
`3.24.4`, root is `overlay` on `/dev/wda` (erofs, read-only) with a tmpfs
upper, `exec` runs as uid 1000.

---

## 4. Persistence

### 4.1 Data disk (IndexedDB)

- One IndexedDB database per disk name: `kwdisk:<name>` (`IdbStore`), object
  stores `blocks` (block → 4096 B, empty = hole over a non-zero base) and
  `meta` (`identity`, `initialized`, `uid`, `gen`).
- Every save is one `readwrite` transaction with
  `durability: "strict"`; the write generation is committed in the same
  transaction, so the stored state is always "after some complete flush"
  and survives tab/OS crash. A mismatched identity (image version) is refused
  or cleared loudly — never silently mixed.
- The **data disk** (`kwdata`, format `v1`) is an ext4 filesystem seeded from
  the kernel's bundled kwsparse template on first use, then stored alone over
  a zero base (template changes do not reset it). It is 4 GiB by default,
  grows to `size` and never shrinks; the guest grows the FS at boot.
- With a data disk, `/data` is mounted and each distro's overlay upper lives
  in `/data/distros/<name>/`.
- **The one-tab lock is the caller's responsibility.** `openDataDisk` mode
  `"persistent"` must only be used by the tab that holds the lock (upstream's
  page uses `navigator.locks`, else a `BroadcastChannel` probe, and falls
  back to mode `"snapshot"`). `@wirtualize/webmachine` currently does **not**
  take this lock (see §7.2).
- `navigator.storage.persist()` is **not** called by the SDK; upstream's page
  calls it and surfaces `estimate()`. The SDK's `CowDisk` exposes
  `.persistent` and `.notice` (why it is not persistent); the wrapper does
  not yet surface them.

**[measured, browser, fresh page]** write phase:
`echo idb-$((6*7)) > /data/probe.txt; sync` → `idb-42`, `df` shows
`/dev/wda 3.9G … /data`; then a **new page load** (same origin): `cat
/data/probe.txt` → `idb-42`, `ls /data` → `lost+found probe.txt`;
guest shutdown logged `kw-shutdown: /data is clean`.

**[measured, Node]** `createImageFromKwsparse(data.img, bundledBoot(module).datadisk)`
→ `{size: 4294967296, blocks: 547}`; Alpine with `disks:[openDisk(data.img)]`
writes `/home/user/persist.txt`, `sync()` → true, `poweroff`; reboot →
`persisted-42` and `/data/distros/alpine` present. `FileDisk` keeps a
`data.img.kwsnap` sidecar with `{uid, gen}` for snapshot identity.

### 4.2 HTTP disks

`openHttpDisk(url)` reads the image lazily with Range requests and keeps
writes in an IndexedDB overlay named by `name` (default the URL); the overlay
is dropped if the image's size/ETag changed. `openDistroDisk` / `{distro: url}`
is read-only, `strict`, and prefetches what the image's distro header asks
for.

### 4.3 OPFS

**Not implemented.** A search of the upstream source and docs for `opfs`,
`navigator.storage.getDirectory`, or "origin private file system" finds
nothing; persistence is IndexedDB only, and `ARCHITECTURE.md` lists OPFS as
**planned**. There is no OPFS code path to enable.

### 4.4 Export / import / reset

- Export: `CowDisk.exportParts({batch=256})` → `gzipBlob(parts)` → a
  `.kwsparse.gz` download. Upstream's page wraps this in
  `web/src/data.ts exportDataDisk()`; the SDK itself exposes the pieces
  (`exportParts`, `gzipBlob`, `encodeKwsparse`), not a one-call export.
- Import: `importDataDisk(bytes, {name, version, size})` decodes kwsparse and
  seeds the store; the disk must be detached.
- Reset: `resetDataDisk({name, version})` clears the store; next boot reseeds
  from the template. `resetHttpDisk(name)` for HTTP overlays.
- Snapshots: `encodeSnapshot`/`decodeSnapshot` produce a compact,
  single-buffer, versioned blob (64 KiB chunk table, zero chunks omitted) that
  can go into IndexedDB, a file, or a custom store. **[measured]**
  512 MiB guest, idle base shell: `snapshot()` 20 ms, encoded **22,349,649
  bytes**, encode 19 ms, restore 72 ms, file content intact. Encoding size
  scales with *used* pages, not RAM.

### 4.5 Snapshot constraints (important for a product feature)

- Restore requires the **same kernel build** (banner fingerprint), memory
  size/type, CPU count, and the **same disks unchanged** (identity +
  generation); otherwise `createKernel({restore})` rejects with a named
  reason.
- Disks are not in the snapshot, so a snapshot is only valid while the disks
  are unchanged. `stop: true` is the usual suspend; `commit`/`hold` allow
  storing before giving up the machine.
- vsock sessions and TCP connections reset on restore; detachable ptys
  survive in the guest (`ttys` + `attach()`).
- Host file systems (mounts) are inline-only for snapshots; worker/SMP or
  `vsock.raw` restore is refused.
- Snapshots are tied to the package version in practice; invalidate stored
  snapshots on upgrade.

---

## 5. Build and reproducibility

### 5.1 What upstream's build needs

`setup.sh` → `zig build` (kwemu) → `kernel/build.sh all`:

- **Zig 0.16.x** (`build.zig.zon` `minimum_zig_version = "0.16.0"`).
- **clang ≥ 21** (22 tested) with the wasm64 target, plus `clang++`, LLVM
  tools (`llvm-ar/nm/objcopy/objdump/ranlib/readelf/strip`), `ld.lld`.
- **A patched wasm-ld** built from **LLVM 22.1.8 source** (sparse: llvm, lld)
  with `kernel/patches/llvm/` (GNU-ld linker-script support, weak-signature
  and non-shared-memory fixes). Stock wasm-ld cannot link the kernel.
- **Binaryen 133** (`wasm-opt --table64-lowering`) for `vmlinux32.wasm`.
- Kernel: Linux v7.3.4 (`7595a62d45e`) + `kernel/patches/linux/` applied as
  branch `kw-arm64-user`; Kbuild runs through
  `kernel/tools/fake-llvm/llvm-wrapper.py`.
- Guest: Alpine 3.24.4 minirootfs, Debian, busybox-static, patched
  erofs-utils, lz4, zstd (pinned with SHA-256).
- Host tools: cmake, ninja, make, gcc, flex, bison, bc, m4, python3, git,
  e2fsprogs (`mke2fs`, `debugfs`, `e2fsck`), patch, perl.
- Cost: ~5 GiB disk, ~12 min first build (README).

Reproducibility: the banner is deterministic — `(unkernel@unkernel)`,
`#<12 hex>` = hash of kernel tree + kwemu + wasm-ld patches + zig version,
date of newest kernel commit — and "two builds of the same tree with the same
toolchain are byte for byte the same" (`kernel/build.sh` header). The build id
is also the snapshot fingerprint.

### 5.2 What is feasible in *this* environment

**[measured]** `ZIG=…/zig-0.16.0 ./setup.sh --check` (in a copy):

```
zig 0.16.0 · node v24.22.2 (JSPI ok) · clang 21.1.8 (wasm64 ok)
ld.lld MISSING · llvm-ar/nm/objcopy/objdump/ranlib/readelf/strip MISSING
flex MISSING · bison MISSING · m4 MISSING
disk WARNING: 6 GiB free; a full setup needs about 5 GiB
```

Verdict:

| Task | Feasible here? | Evidence |
| --- | --- | --- |
| Consume the published wasm / run it | **Yes** | §8 probes |
| Build kwemu (`zig build`) | **Yes** | Zig 0.16.0 installed via `mise install zig@0.16.0`; `zig build` exit 0, produced `zig-out/lib/{kwemu.o 238,999 B, kwemu-jit.o 632,782 B, libkwemu.a 239,482 B, native/}` |
| Build the full `unkernel.wasm` | **No, not without root** | missing `flex`, `bison`, `m4` and `ld.lld`; the other LLVM tools exist only as versioned `llvm-*-21` binaries under `/usr/lib/llvm-21/bin` (no unversioned names on `PATH`), and the patched LLVM 22 wasm-ld must still be built (source + 12 min + 5 GiB) |
| Build distro images | **Untested** | needs `erofs-utils` built from source (pinned, patched) plus downloads; e2fsprogs is present. Images are release assets anyway |

Upshot: a full from-source kernel build is an **unattended-but-root** task
here (apt: `lld llvm-dev flex bison m4`), plus ~5 GiB and ~12 min, plus a
patched LLVM 22 build. It is technically feasible on a machine where we can
install packages; it is not part of the normal developer loop, and it is not
needed to ship: the npm package carries the built wasm.

---

## 6. Licensing and provenance

### 6.1 Boundaries (per file, not per repository)

| Component | License | Evidence |
| --- | --- | --- |
| SDK: `js/**` | **MIT** | SPDX headers `// SPDX-License-Identifier: MIT`; `LICENSE-MIT` |
| Page: `web/**`, SDK tests | **MIT** | README "License" |
| Emulator + kernel-side glue: `src/**` (Zig), `guest/src/**` (C), `build.zig` | **GPL-2.0-or-later** | SPDX headers |
| Linux 7.3.4 + `kernel/patches/linux/**` | **GPL-2.0-only** | README "License"; patch headers; Linux `COPYING` |
| `kernel/tools/fake-llvm` | **GPL-2.0-only** | README |
| `kernel/patches/llvm/**` | Apache-2.0 WITH LLVM-exception | README |
| `dist/unkernel.wasm` (kernel + BusyBox initramfs) | **GPL-2.0** (combined binary) | `THIRD-PARTY.md`; package.json `"license": "MIT AND GPL-2.0-only"` |
| `virgl.wasm` / `virgl.mjs` | GPL-2.0-or-later module; virglrenderer/Emscripten/musl MIT, compiler-rt Apache-2.0 WITH LLVM-exception | `THIRD-PARTY.md` |
| `kwvk-naga.wasm` | naga + Rust deps MIT/Apache-2.0; glue GPL-2.0-or-later | `THIRD-PARTY.md` |

**The npm tarball contains no source** (21 files: `dist/`, `LICENSE`,
`LICENSE-MIT`, `THIRD-PARTY.md`, `README.md`, `package.json`). It does ship
the GPL text and third-party notices, but GPL-2.0 §3 also requires source (or
a written offer) for the GPL binary you distribute. The corresponding source
is the GitHub tag `v0.2.0-261127-3b71fa5` (`3b71fa5`) with the pinned
toolchain and `setup.sh`; the release's asset list has no source tarball
(only GitHub's auto-generated tag archives).

### 6.2 What this means for us

- **Consuming the npm package as a dependency** (what we do today): we are
  not distributing anything; MIT terms apply to the SDK code we import; the
  GPL wasm is fetched/loaded at runtime from our own bundle or a CDN.
  Retain `LICENSE-MIT` and copyright notices in redistributed SDK code.
- **Redistributing `unkernel.wasm`** (self-hosting the 11 MB asset, which any
  production deployment does): that is distribution of a GPL-2.0 binary.
  Obligations: ship the GPL text + `THIRD-PARTY.md` notices, and provide the
  complete corresponding source (or a valid written offer) for that exact
  build — i.e. point at the upstream tag/commit plus the pinned toolchain and
  build scripts, and keep our own modifications' source available. Do not
  relicense, do not strip notices.
- **Modifying the kernel/emulator**: the modified wasm must be distributed
  under GPL-2.0 with source. Our TypeScript wrapper can stay MIT if it is a
  separate work communicating at arm's length (wasm imports/exports); that is
  the intended boundary in ADR-0001. This is an engineering reading, not legal
  advice; get counsel before shipping a modified kernel in a proprietary
  product.
- **Distro images** carry the distributions' own licenses; they are separate
  release assets, not part of the npm package.
- Snapshot blobs contain guest RAM (possibly user data and GPL binaries at
  rest) — treat them as opaque user data, but be aware they embed kernel code
  pages; no extra obligation beyond distributing the wasm, but they are
  sensitive.

---

## 7. Integration recommendation

### 7.1 Options

| Model | What it means | Cost / risk | Verdict |
| --- | --- | --- | --- |
| **Dependency** (current) | `"unkernel": "0.2.0-261127-3b71fa5"`, load `unkernel.wasm` from the package | smallest surface; upstream fixes; prerelease churn; 15 MB install; single maintainer; asset served from our origin anyway | **Keep, with hardening** |
| **Vendored binary** | copy `unkernel.wasm` + licenses into our repo/build output, keep using the npm JS SDK or a pinned copy | byte pinning, no npm at runtime; 11 MB binary in git (bad) or in a build artifact store; we become the GPL distributor; still no kernel changes | Use for **deployment** artifacts, not git |
| **Fork** | fork repo, patch kernel/emulator, build with Zig 0.16 + patched LLVM 22 | 5 GiB / 12 min builds, root packages, GPL publishing, rebase burden against a fast-moving upstream | Only when a kernel/device change is required |

**Recommendation: stay on the pinned npm dependency, and treat the wasm as a
first-class deployment artifact we own.**

Concretely:

1. Keep the exact version pin (already in `packages/core/package.json` and
   `apps/web/package.json`), and record the tarball integrity from
   `pnpm-lock.yaml` plus a SHA-256 of `dist/unkernel.wasm` in CI.
2. Self-host `unkernel.wasm` (hashed, immutable, `application/wasm`,
   long-cache) and publish the GPL source pointer for that exact version in
   an `/licenses` page; ship `LICENSE`, `LICENSE-MIT`, `THIRD-PARTY.md`.
3. Do **not** vendor into git; if we need a frozen binary, put it in the
   release/build cache with its hash and license bundle.
4. Re-evaluate a fork only for a concrete missing capability (e.g. an OPFS or
   WebGPU device, or a kernel fix), and publish patches under GPL as
   ADR-0001 already commits to.

### 7.2 Concrete integration risks (with evidence)

| # | Risk | Evidence | Severity | Mitigation |
| --- | --- | --- | --- | --- |
| 1 | **Prerelease-only versioning**: no stable `0.2.0`; every release is `0.2.0-<date>-<sha>`; the clone is ahead of the tag | `npm view unkernel versions`; `ETARGET` on `@0.2.0` | High | Pin exact; upgrade deliberately with full test + bench; track commit diffs |
| 2 | **JSPI-only**: no fallback, no polyfill; Firefox 153+/Safari 27+ only | `checkSupport`; docs | High | Feature-gate with a clear unsupported page; keep the x86/other backend roadmap |
| 3 | **Persistence without a one-tab lock**: two tabs open the same IDB store `kwdisk:kwdata-v1` | `packages/core/src/machine.ts` passes `{kind:"data"}`; upstream `openDataDisk` doc: "the caller holds the one-tab lock" | High | Add `navigator.locks` + BroadcastChannel probe in `WebMachine`, mode `"snapshot"` otherwise |
| 4 | **Persistence status is optimistic**: reports `{enabled:true}` before the store opens; upstream may fall back to an in-memory disk with a `notice` | `machine.ts createPersistenceDisks()`; `js/web/disk.ts` fallback; `CowDisk.notice` | Medium | Read back `disk.persistent`/`notice` via the instance or a probe; report honestly |
| 5 | **Snapshot holds full RAM**: 512 MiB → 22 MB encoded idle, but a busy guest approaches RAM size | probe6 | Medium | Encode with `dropCaches`, compress, enforce a quota, version by kernel fingerprint |
| 6 | **Snapshot/disk coupling**: restore rejects changed disks and other kernel builds | `snapshot.ts`, `createKernel({restore})` checks | Medium | Store snapshot + disk generation + app/backend version together; invalidate on upgrade |
| 7 | **COOP/COEP side effects**: required for SAB/SMP; breaks third-party images/iframes without CORP/CORS | Vite config; our measured matrix | Medium | Serve distro images with CORP/CORS; document for embedders |
| 8 | **CSP**: runtime `WebAssembly.compile` (kernel + JIT) needs `'wasm-unsafe-eval'`; workers are Blob URLs | `web.mjs` inlined workers; JitHost | Medium | Publish CSP guidance; test in a CSP-enabled page |
| 9 | **11.3 MB kernel asset**: cold boot downloads it; 2 GiB default RAM on Node | probe1, sizes | Medium | Hashed immutable caching, preload, gzip (4.2 MB), explicit `memoryMiB` |
| 10 | **Worker/SMP marked experimental upstream** and untested by our suite; SMP needs isolation + worker, and adds boot time | docs `10.worker.md`; STATUS.md | Medium | Add worker + SMP browser tests before exposing; default `smp:false` until measured |
| 11 | **Only aarch64 user space**: no x86 Windows/Linux binaries | architecture | Accepted | Separate x86 backend (ROADMAP Phase 4) |
| 12 | **`exec` depends on guest kwtty + vsock**; custom images without the kw layer lose it | `js/core/tty.ts`, base layer | Medium | Only ship upstream-built images or add the kw layer |
| 13 | **Single-maintainer upstream**, fast-moving `main`, doc/code drift (VK port 1021 vs 1018) | clone vs docs | Medium | Pin, test, keep a fork option warm |
| 14 | **GPL distribution obligations** once we self-host the wasm | §6 | Medium | License page + source offer + notices in the release |
| 15 | **Network is not transparent**: no IPv6, no inbound, Wisp has no half-close/DNS and placeholder addresses | docs `3.network.md`; README limits | Low/Medium | Use `vm.connect`/`vm.fetch` for guest servers; be explicit in UI |

### 7.3 Minimal embedding sketch (Vite + TypeScript)

```ts
// vite.config.ts
import { defineConfig } from "vite";

const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

export default defineConfig({
  server: { headers: isolation },
  preview: { headers: isolation },
  optimizeDeps: { exclude: ["unkernel"] }, // keep new URL("./unkernel.wasm", import.meta.url)
  worker: { format: "es" },                // SDK worker entry is a module worker
});
```

```ts
// src/machine.ts
import { checkSupport, createKernel, type KernelHandle } from "unkernel/web";

export async function startMachine(opts: {
  distroUrl?: string;          // erofs, served with Range + CORP
  persist?: boolean;
  worker?: boolean;
  onOutput: (bytes: Uint8Array) => void;
}): Promise<KernelHandle> {
  const support = await checkSupport();
  if (!support.ok) throw new Error(`Unsupported browser: ${support.problems.join("; ")}`);

  const vm = await createKernel({
    worker: opts.worker ?? true,             // WorkerKernel; same handle surface
    memoryMiB: 512,                          // explicit: memory is fixed at boot
    memoryFallbackMiB: [256, 128],
    distro: opts.distroUrl,                  // omit => bundled base shell
    disks: opts.persist ? [{ kind: "data", template: "bundled" }] : undefined,
    display: undefined,                      // no /dev/fb0 unless asked
    jit: true,
    onOutput: opts.onOutput,
    onProgress: (p) => console.debug("boot", p.stage),
  });

  // terminal input
  // term.onData((d) => vm.write(d));  vm.resize(cols, rows);
  // files live: const { stdout } = await vm.exec("uname", ["-a"]);
  // clean stop: await vm.exec("poweroff", []); await vm.exited;
  return vm;
}
```

Notes for the sketch: `worker: true` requires no isolation for a single CPU
(messages transport), but `cpus > 1` needs isolation and
`webCpuBlocker()` returning `undefined`; `distroUrl` must be same-origin or
CORS/CORP-clean under COEP; keep the wasm asset on a long-cache immutable
path; `tsconfig` needs `"lib": ["DOM"]` (or `skipLibCheck`) because the
published types use DOM `WebAssembly` types.

---

## 8. Test evidence

All probes are in `/tmp/opencode/unkernel-probe` (outside the repository),
against `unkernel@0.2.0-261127-3b71fa5`.

### 8.1 Node: base shell, `echo`/`uname`, shutdown (`probe1.mjs`)

Command: `node probe1.mjs` (`createKernel({memoryMiB:512,
memoryFallbackMiB:[256,128], onOutput})`, then `write("uname -a; echo
PROBE_OK; …; poweroff\n")`).

Real output (excerpt; full log 5,109 bytes):

```
BOOTED in 73 ms; cmdline: console=hvc0 rdinit=/init mem: 512 memory64: false
stats: {"switches":3,…,"compileMs":24.798…,"cpus":1,"jit":{"enabled":true,…}}
[    0.011844] kwemu: features fp asimd aes pmull sha1 sha2 crc32 atomics cpuid sha3 sha512 (kwemu implements 0xff, enabled 0xff)
[    0.012904] Memory: 503360K/524224K available (0K kernel code, 645K rwdata, 600K rodata, 24K init, 9515K bss, 20288K reserved, 0K cma-reserved)
[    0.035089] kwvsock: host vsock, guest CID 3
[    0.038182] Run /init as init process
unkernel base shell (base-1790052c697a11d3): no distro image (no disk labelled kwroot)
base ~ # uname -a; echo PROBE_OK; …
Linux unkernel 7.3.4+ #61333373f687 Tue Nov 24 17:43:08 UTC 2026 aarch64 Linux
PROBE_OK
The system is going down NOW! … reboot: Power down
EXITED {"code":0,"reason":"halt","kind":"halt"} in 2208 ms
```

### 8.2 Node: `exec`, pty, exit codes, stats (`probe2.mjs`)

```
EXEC uname: {"stdout":"Linux unkernel 7.3.4+ #61333373f687 … aarch64 Linux\n","stderr":"","exitCode":0,"signal":null}
EXEC sh: "from-exec\nuid=0(root) gid=0(root) groups=0(root)\nprocessor\t: 0\n…"
EXEC exit7: {"stdout":"","stderr":"","exitCode":7,"signal":null}
PTY ended: {"type":"exit","code":0}
PTY tail: "base ~ # tty; echo PTY_OK; stty size; exit\r\n/dev/pts/0\r\nPTY_OK\r\n24 80\r\n"
STATS: {"switches":482,…,"jit":{"enabled":true,"requested":true,"compiled":2,"live":2,"bytes":26579,…}}
STOP: {"code":0,"reason":"stopped by the host","kind":"stopped"}
```

`df -h /` in the base shell fails (`can't find mount point`): the base
initramfs has no mounted root FS view for `df`, unlike a distro overlay.

### 8.3 Node: SMP, snapshot/restore, worker (`probe3.mjs`)

```
SMP cpus: 2 boot ms 226
SMP exec: "2\n2\nLinux unkernel 7.3.4+ #61333373f687 SMP … aarch64 Linux\n"
SNAPSHOT: {"v":1,"cpus":2,"mem64":false,"memBytes":536870912,"disks":0,"freeBytes":500428800}
RESTORED in 218 ms, cpus: 2
RESTORE exec: "RESTORED_OK\n2\n"
WORKER boot ms 85 transport: shared
WORKER exec: "WORKER_OK\naarch64\n"
```

### 8.4 Node: Alpine distro (`probe4.mjs`)

```
DISTRO path: ~/.cache/unkernel/v0.2.0-261127-3b71fa5/alpine.erofs fetch ms 912
BOOT ms 76 cmdline: console=hvc0 rdinit=/init
distro info: {"fs":"erofs","label":"kwroot","size":4046848,"distro":"alpine","image":"alpine-3.24.4-93ad57964db113e1",…}
3.24.4
Linux unkernel 7.3.4+ … aarch64 Linux
uid=1000(user) gid=1000(user) groups=10(wheel),18(audio),23(input),27(video),100(users),1000(user)
overlay 246.8M 0 246.8M 0% /
/dev/wda on /run/kw-lower/kw/distro type erofs (ro,…)
overlay on / type overlay (rw,…upperdir=/kw/tmp/upper…)
```

### 8.5 Node: data-disk persistence (`probe5.mjs`)

```
BUNDLED sections: {"initrd":1562712,"cmdline":"console=hvc0 rdinit=/init","datadisk":17542}
DATA IMAGE: {"size":4294967296,"blocks":547} file size 4294967296
DISK: FileDisk size 4294967296 readOnly false
WRITE: "persisted-42\n/dev/wdb 3.9G 96.0K 3.9G 0% /data\n"
SYNC: true
EXIT1: {"code":0,"reason":"halt","kind":"halt"}
AFTER REBOOT: "persisted-42\nalpine\n"
```

### 8.6 Node: snapshot encoding round trip (`probe6.mjs`)

```
SNAPSHOT ms 20 memBytes 536870912 encodedBytes 22349649 encodeMs 19 freeBytes 511787008
DECODED {"v":1,"cpus":1,"mem":536870912,…}
RESTORE ms 72 OUT "before-snapshot\nROUNDTRIP_OK\n"
```

### 8.7 Node: default memory and exec latency (`probe7.mjs`)

```
default memoryMiB 2048 memory64 false boot ms 112
MemTotal: 2054540 kB
exec sh -c true ms: 142,3,3,3,3,2,3,2,2,2   (first call includes kwtty handshake)
cat /proc/version ms 2
```

### 8.8 Node: mounts, shm, vsock (`probe9/10.mjs`)

```
MOUNT stdout: "hi-from-tree\nfrom-memfs\nkw9p:fs1 on /mnt/host type 9p (rw,…,msize=131072,trans=fd)…"
MEMFS out.txt: "written\n"
SHM cat: "shm-from-host\u0000…"   SHM output: "result"   inPlace: true
VSOCK exec stdout: "" exit 0 received: "hello-vsock\n"
MEMFS after.txt: "mount-write\n"
```

### 8.9 Chromium matrix (`browser.mjs`, `idb.mjs`)

Chromium 158.0.8127.18 headless, 512 MiB, base shell, local static server
(one instance with COOP/COEP, one without):

| Case | Boot | transport | cpus | Result |
| --- | --- | --- | --- | --- |
| isolated, main thread | 98 ms | inline | 1 | `BROWSER_OK`, halt 0 |
| plain (no COOP/COEP), main thread | 91 ms | inline | 1 | `BROWSER_OK`, halt 0 |
| isolated, worker | 96 ms | shared | 1 | `exec` → `BROWSER_EXEC_OK` |
| plain, worker | 94 ms | messages | 1 | `exec` → `BROWSER_EXEC_OK` |
| isolated, worker, `cpus: 2` | 293 ms | shared | 2 | `nproc` 2, SMP banner |
| IndexedDB, write then fresh page | guest uptime ~2.4 s incl. poweroff (kernel log) | inline | 1 | `idb-42` persisted, `/data` clean |

### 8.10 Failures observed (verbatim)

```
$ npm install unkernel@0.2.0
npm error code ETARGET
npm error notarget No matching version found for unkernel@0.2.0.

$ node probe5.mjs   # loadKernelModule(bundledKernelUrl)
BootError: Network error fetching file:///…/dist/unkernel.wasm: fetch failed
  [cause]: TypeError: fetch failed
    [cause]: Error: not implemented... yet...
```

Both are documented in §2.12 and §7.2.

### 8.11 What was *not* verified

Firefox and Safari (not installed), real Wisp networking, Debian boot, GL/
Vulkan/VA-API, audio, snapshots in the browser UI, CSP-enforced pages,
multi-tab lock behaviour, >2 GiB memory, long-running stability, and
multi-machine concurrency. Claims about those are upstream documentation only.

---

## Key facts

- **Architecture:** Linux 7.3.4 kernel compiled to wasm (`arch/wasm`, real
  Sv48 MMU, scheduler, ext4/overlayfs, TCP/IP) + **kwemu**, a Zig AArch64
  EL0 emulator linked in; only user code is emulated (decoded interpreter +
  wasm JIT at 2^17-instruction threshold). Devices are paravirtual `kw*`
  drivers over 42 `unkernel`-module imports; task switching is JSPI.
- **One wasm module, one instance per CPU.** UP is the default; SMP boots
  from a patch carried in the bundle and needs `SharedArrayBuffer` + threads
  (Node, or browser worker on a cross-origin isolated page).
- **Hard requirement: JSPI.** Chrome/Edge 137+, Firefox 153+, Safari 27+
  (documented). `checkSupport()` does a real suspend/resume test; no
  polyfill.
- **COOP/COEP are not required to boot** (measured). They are required for
  `SharedArrayBuffer`, the `shared` transport and SMP.
- **No distro needed:** the bundle boots a base shell (BusyBox + kw tools) in
  **68–140 ms** (measured); Alpine 3.24.4 is a 3.9 MiB erofs release asset
  and boots in 76 ms.
- **Artifacts:** 11,328,192-byte `unkernel.wasm` (4.2 MiB gzipped);
  1.49 MiB initramfs; 17,542-byte data-disk template; 1.46 MiB SMP patch;
  15.5 MB unpacked npm package; no source in the tarball.
- **API:** `createKernel()` → `KernelHandle` with `onOutput/write/resize/
  exited/output/input`, `exec` (pipes, `ExecResult`), `spawn` (pty or pipes),
  `attach`, `mount`, `vsock`, `connect`/`fetch`, `shm`, `frame`/`evdev`/
  `sound`, `snapshot`/`restore`, `stats`, `sync`, `stop`, `checkSupport`.
  Worker mode returns `WorkerKernel` with the same surface and a
  `transport` of `inline | messages | shared`.
- **Persistence:** IndexedDB copy-on-write data disk (`kwdisk:<name>`,
  4 GiB ext4 `kwdata`, strict-durability transactions, generation counters),
  HTTP disks with IDB overlay, export/import/reset via `CowDisk.exportParts`/
  `importDataDisk`/`resetDataDisk`. **OPFS is not implemented.** Browser
  persistence across a fresh page load and Node file-disk persistence across
  reboot both verified.
- **Snapshots:** full RAM image + device/disk identities; 512 MiB idle guest
  → 20 ms capture, 22.3 MB encoded, 72 ms restore (measured). Disks are not
  copied; restore requires the same kernel build, CPU count and unchanged
  disks; vsock/TCP reset, detachable ptys survive.
- **Build:** Zig 0.16 + clang ≥ 21 + **patched LLVM 22 wasm-ld** + Binaryen
  133 + Linux 7.3.4 + patches; ~5 GiB, ~12 min, mostly the linker. `zig
  build` (kwemu) succeeds here; a full `unkernel.wasm` build is blocked by
  missing root packages (`flex`, `bison`, `m4`, `ld.lld`).
- **Licensing:** SDK (`js/`) MIT; emulator/kernel glue GPL-2.0-or-later;
  Linux + patches GPL-2.0-only; shipped `unkernel.wasm` is GPL-2.0. npm
  metadata: `MIT AND GPL-2.0-only`. Redistributing the wasm requires notices
  **and** source availability for that exact build.
- **Recommendation:** keep the **pinned npm dependency**, harden it (artifact
  hash, self-hosted immutable wasm, GPL source pointer, one-tab lock,
  honest persistence status, worker/SMP tests). Vendor only as a deployment
  artifact; fork only for a kernel/device change we actually need.

---

## Citations

Upstream project and docs:

- Repository: <https://github.com/pithings/unkernel> (clone HEAD
  `bc6e5ba`, 2026-11-27)
- npm package: <https://www.npmjs.com/package/unkernel> (latest
  `0.2.0-261127-3b71fa5`)
- Release + assets: <https://github.com/pithings/unkernel/releases/tag/v0.2.0-261127-3b71fa5>
- `README.md` ("How it works", "Known limits", "Building from source",
  "License"), `AGENTS.md`, and the design notes at the top of
  `js/core/kernel.ts` and `js/core/instance.ts`.
- `docs/1.sdk/{0.index,1.console,2.programs,3.network,4.disks,5.mounts,6.vsock,7.shm,8.display,9.graphics,10.worker,11.options}.md`
- `.agents/kernel.md`, `.agents/kwemu.md`, `.agents/toolchain.md`,
  `.agents/data-disk.md`, `.agents/status.md`, `.agents/web.md`,
  `.agents/kernel/{smp,parking,devices,config,tests,guest}.md`
- `include/kw_emu.h` (ABI 4: events, Sv48 PTEs, `KW_CPU_SIZE`, `KW_ISA_*`)
- `build.zig`, `build.zig.zon`, `package.json`, `setup.sh`, `kernel/build.sh`,
  `kernel/README.md`, `guest/README.md`, `THIRD-PARTY.md`, `LICENSE`,
  `LICENSE-MIT`

Source files quoted (clone paths):

- `js/core/instance.ts` — `CreateKernelOptions`, `KernelHandle`,
  `KernelInstance`, `createKernelOn`, `WorkerOption`, `InstanceStats`
- `js/core/kernel.ts` — `KernelConfig`, `bundledBoot`, `moduleIsMemory64`,
  `ExitKind`, import contract
- `js/core/load.ts` — `BootError`, `loadKernelModule`, gzip/streaming
- `js/core/support.ts` — `checkSupport`, `checkJspi`
- `js/core/tty.ts` — `TTY_PORT` 1022, `ExecOptions`, `ExecResult`, `Pty`,
  `Subprocess`, `PtyError`
- `js/core/vsock.ts` — `VSOCK_HOST_CID` 2, `VSOCK_GUEST_CID` 3, `Vsock`,
  `VsockConnection`
- `js/core/9p.ts` — `P9_PORT` 564; `js/core/mounts.ts` — `MountsOption`,
  `MountOptions`, `Mount`
- `js/core/memfs.ts` — `MemoryFs`; `js/node/nodefs.ts` — `nodeFs`
- `js/core/shm.ts` — `Shm`, `ShmFile`; `js/core/commands.ts` — `HostCommand`,
  `CMD_PORT` 1020
- `js/core/gl.ts` 1019, `js/core/vk.ts` 1018, `js/core/va.ts` 1024
- `js/core/block.ts` — `BlockDevice`, `CowDisk`, `HttpBase`,
  `HttpBaseOptions`, `exportParts`
- `js/core/devices.ts` — `DiskSpec`, `DataDiskSpec`, `FileDiskSpec`,
  `HttpDiskSpec`, `NetSpec`
- `js/core/snapshot.ts` — `KernelSnapshot`, `SnapshotOptions`,
  `encodeSnapshot`/`decodeSnapshot`, `SHARED_SNAPSHOT_BYTES`
- `js/core/kpatch.ts`, `js/core/kremap.ts` — UP→SMP patch application
- `js/node/disk.ts` — `FileDisk`, `openDisk`, `openDistroDisk`,
  `createImageFromKwsparse`
- `js/node/distro-fetch.ts` — `fetchDistro`, `RELEASE_REPO`,
  `defaultCacheDir`, SHA-256 verification
- `js/node/platform.ts`, `js/node/devices.ts`, `js/web/platform.ts`,
  `js/web/devices.ts`, `js/web/memory.ts`, `js/web/cpu.ts`,
  `js/web/disk.ts`
- `js/core/worker-host.ts` — `checkWorkerOptions`
- `web/src/data.ts` — one-tab lock, `exportDataDisk`, storage persistence
- `web/vite.config.ts` — COOP/COEP headers, worker format, kernel assets
- `src/**` (kwemu), `guest/src/**` (kwtty/kw9p/kwvsock/kwshm/kwcmd/kwbox)

External specifications:

- JSPI: <https://github.com/WebAssembly/js-promise-integration>
- Wisp: <https://github.com/MercuryWorkshop/wisp-protocol>
- Linux v7.3.4: <https://kernel.org>

WebMachine files referenced:

- `docs/decisions/0001-unkernel-initial-backend.md`
- `ARCHITECTURE.md` (§2 boot path, §4 storage, §5 constraints)
- `STATUS.md`, `ROADMAP.md`
- `packages/core/src/machine.ts`, `packages/core/src/types.ts`,
  `packages/core/package.json`
- `apps/web/vite.config.ts`, `apps/web/package.json`
