# Android aarch64 userspace on the Unkernel ARM64 guest

Status: 2026-11-30. First milestone: **real Android aarch64 userspace binaries
(bionic, not glibc) execute in the existing Unkernel ARM64 guest**. This is
binary-level userspace compatibility, not an Android OS port or an Android
desktop. The measured evidence is in
[`experiments/android-arm64/results/`](../../experiments/android-arm64/results/).

## Result in one paragraph

The official Termux bootstrap (bionic-linked NDK binaries) plus Termux's
`aosp-libs` package (Android 9 `linker64`, `libc.so`, `libm.so`, `libdl.so`,
`liblog.so`, …) and `aosp-utils` (AOSP `toybox`, `mksh`) ran on the Unkernel
base shell. The guest was `Linux 7.3.4+ … aarch64 Linux` with a 256 MiB guest
and two read-only 9p mounts. Termux `bash`, GNU `coreutils`, `dpkg`, AOSP
`toybox` and AOSP `mksh` all produced correct stdout, stderr and exit codes.
No guest kernel syscall error appeared in the console. Android **services**
did fail, exactly as expected: there is no property service, no
`/system/bin/app_process` (zygote/ART), and no binder/ashmem/SELinux Android
stack. Everything below this line is userspace compatibility; nothing below it
is an Android OS claim.

## Bundle provenance

The bundle is not committed. `pnpm setup:android`
([`scripts/fetch-android-arm64.mjs`](../../scripts/fetch-android-arm64.mjs))
downloads, size-checks and SHA-256-checks these pinned artifacts into the
gitignored `experiments/android-arm64/.cache/`:

| Artifact | Bytes | SHA-256 | Source |
| --- | ---: | --- | --- |
| `bootstrap-aarch64.zip` | 33,095,803 | `a8f258ab7f34d004c58d82c816040c8829e274ca1d22bcb2dec4b0beaade5be1` | [Termux `bootstrap-2026.11.29-r1+apt.android-7`](https://github.com/termux/termux-packages/releases/tag/bootstrap-2026.11.29-r1%2Bapt.android-7) |
| `aosp-libs_9.0.0-r76-5_aarch64.deb` | 9,738,936 | `6370bfb9d02ff2d61a67e5384fb3d30707ba967bc0f871b5afc9ad8a0ea9b3ed` | [`packages-cf.termux.dev` main/aosp-libs](https://packages-cf.termux.dev/apt/termux-main/pool/main/a/aosp-libs/aosp-libs_9.0.0-r76-5_aarch64.deb) |
| `aosp-utils_9.0.0-r76-5_aarch64.deb` | 336,552 | `ecafb475cadc015f4fe5eefb7796193ea6ab7c50a1a647ae8ba868df434b73d5` | [`packages-cf.termux.dev` main/aosp-utils](https://packages-cf.termux.dev/apt/termux-main/pool/main/a/aosp-utils/aosp-utils_9.0.0-r76-5_aarch64.deb) |
| `libandroid-stub_30-3_aarch64.deb` | 27,348 | `88c7f4ba78a5eb57eafc2f1102ceea562a156fe7346528ca35c771eb0927fefc` | [`packages-cf.termux.dev` main/libandroid-stub](https://packages-cf.termux.dev/apt/termux-main/pool/main/liba/libandroid-stub/libandroid-stub_30-3_aarch64.deb) |

Why `aosp-libs` is needed: the current Termux bootstrap deliberately does not
ship the bionic loader or libc. On a real device the Termux app's `aosp-libs`
package supplies them under `$PREFIX/opt/aosp`, and `/system` points there.
The fetch script recreates that layout:

```
prefix/
  bin/bash, bin/coreutils, bin/dpkg, …        # Termux NDK binaries
  lib/libandroid-support.so, …                # Termux libraries
  opt/aosp/bin/linker64                       # Android 9 bionic loader
  opt/aosp/lib64/libc.so, libm.so, libdl.so   # Android 9 bionic libs
  opt/aosp/bin/toybox, bin/sh (mksh)          # AOSP utilities
```

The guest mounts `prefix` at the hard-coded Termux path
`/data/data/com.termux/files/usr`, and `prefix/opt/aosp` at `/system`, both
read-only over 9p. The hard-coded paths are required because the binaries'
`DT_RUNPATH` and `PT_INTERP` name them directly.

Licensing: these are third-party Termux/AOSP packages with their own
GPL/LGPL/Apache notices. Only this fetch script and the measurement JSON are in
the repository; no package binary or system image is redistributed here.

## Guest and loader evidence

Host-side `file`/`readelf` on the staged files (the gate also parses these
fields itself):

```text
bin/bash: ELF 64-bit LSB shared object, ARM aarch64, …,
          dynamically linked, interpreter /system/bin/linker64,
          for Android 24, built by NDK r29 (14206865), stripped
bin/coreutils: … for Android 24, built by NDK r30 (16248370) …
bin/dpkg:  … for Android 24, built by NDK r28c (13676358) …
opt/aosp/bin/toybox: … for Android 28, BuildID[md5/uuid]=c6e745d7…, stripped
opt/aosp/bin/sh:     … for Android 28, BuildID[md5/uuid]=c3b42e01…, stripped
opt/aosp/bin/linker64: ELF 64-bit LSB shared object, ARM aarch64, not stripped
```

`readelf -d` dependencies (the `ldd` equivalent here):

| Binary | `PT_INTERP` | `DT_NEEDED` |
| --- | --- | --- |
| Termux `bash` | `/system/bin/linker64` | `libandroid-support.so`, `libreadline.so.8`, `libiconv.so`, `libdl.so`, `libc.so` |
| Termux `coreutils` | `/system/bin/linker64` | `libandroid-support.so`, `libandroid-selinux.so`, `libgmp.so`, `libcrypto.so.3`, `libiconv.so`, `libc.so`, `libdl.so` |
| Termux `dpkg` | `/system/bin/linker64` | `libmd.so`, `libc.so` |
| AOSP `toybox` | `/system/bin/linker64` | `liblog.so`, `libcutils.so`, `libcrypto.so`, `libz.so`, `libc.so`, `libm.so`, `libdl.so` |
| AOSP `mksh` | `/system/bin/linker64` | `libc++.so`, `libc.so`, `libm.so`, `libdl.so` |
| bionic `libc.so` | — | `ld-android.so`, `libdl.so` |

All are `e_machine 183` (AArch64) and carry the bionic interpreter path. This
is Android bionic, not glibc: no `ld-linux-aarch64.so.1`, no `/lib/ld-*`.

### The loader cannot be invoked directly on Android 9

The task's example form `…/linker64 PROGRAM ARGS` does **not** work with the
Android 9 bionic loader in `aosp-libs`:

```text
$ /system/bin/linker64 --list /system/bin/toybox
This is /system/bin/linker64, the helper program for dynamic executables.
exit 0
$ /system/bin/linker64 /system/bin/toybox echo LINKED-42
This is /system/bin/linker64, the helper program for dynamic executables.
exit 0
```

This is the loader's documented Android 9 behaviour, not a Unkernel failure.
Android 9's `linker_main.cpp` compares `AT_ENTRY` with its own `_start`; when
equal it prints that banner and exits 0. Direct loading of a program was added
later (the modern linker accepts `linker64 [--list] PROGRAM`). The working path
is to execute the Android binary itself: the kernel reads `PT_INTERP` and
loads `/system/bin/linker64` as the interpreter. That is how every command in
the next section ran. Getting a newer bionic loader to test direct invocation
was not attempted.

## What ran

Measured on 2026-11-30 with `pnpm test:android-userspace` (Node 24.22.2,
Unkernel `0.2.0-261127-3b71fa5`, base shell, 256 MiB, 1 CPU, 9p read-only
mounts). `boot` is `WebMachine.boot()`; commands are sequential `exec` calls.

| Check | Command | Exit | Output |
| --- | --- | ---: | --- |
| kernel | `uname -a` | 0 | `Linux unkernel 7.3.4+ #61333373f687 … aarch64 Linux` |
| Termux bash marker | `bash -c 'echo ANDROID-$((6*7))'` | 0 | `ANDROID-42` |
| Termux bash status | `bash -c 'exit 7'` | 7 | — |
| Termux bash stdout/stderr | `bash -c 'echo OUT-42; echo ERR-43 >&2; exit 3'` | 3 | `OUT-42` / `ERR-43` |
| Termux bash pipeline + sleep | `printf … \| sort \| tr …; sleep 0.05; echo SLEPT` | 0 | `a,b,` / `SLEPT` |
| Termux coreutils | `coreutils --version` | 0 | `coreutils (GNU coreutils) 9.12` |
| Termux dpkg | `dpkg --print-architecture` | 0 | `aarch64` |
| AOSP toybox | `toybox echo TOYBOX-42` | 0 | `TOYBOX-42` |
| AOSP toybox | `toybox uname -a` | 0 | `Linux unkernel 7.3.4+ … aarch64` |
| AOSP mksh | `/system/bin/sh -c 'echo MKSH-44'` | 0 | `MKSH-44` |
| AOSP toybox | `toybox dmesg` | 0 | real guest kernel log (`Linux version 7.3.4+ …`) |

Additional probes (same boot, not all in the gate) also passed: `toybox ps`,
`toybox top -n 1 -b`, `toybox free`, `toybox mount`, `toybox id`, `toybox date`,
`bash` signal trapping (`TRAPPED`/`AFTER`), background job + `wait`, `nproc`
(1), and `dpkg --version`. No `kwemu: unknown syscall`/`unimplemented` message
was printed in the guest console for any of these.

Timing from the committed reports: boot **136–251 ms**, all mounts and commands
**2.0–2.6 s**, whole gate **2.1–2.8 s** across two runs (first-time 9p reads:
`coreutils --version` 322–957 ms, `bash` 153–382 ms). This is well under the
60 s budget and is not a benchmark claim.

## What failed, and exactly where the boundary is

These are Android **platform** failures on a plain Linux kernel, not bionic
loader failures:

| Probe | Result | Meaning |
| --- | --- | --- |
| `toybox setprop wm.test 42` | exit 1, `libc: Using old property service protocol ("ro.property_service.version" is not set)` + `setprop: failed to set property 'wm.test' to '42'` | No Android property service; the bionic client falls back to the old `/dev/socket/property_service` protocol, which is absent. |
| `toybox start` | exit 1, same property-service warning + `start: failed to set property 'ctl.start' to 'netd'` | No `init`/property-driven service manager. |
| Termux `getprop` | exit 127, `/system/bin/getprop: not found` | The Termux wrapper expects an AOSP `getprop` binary in the system image; none was staged. This is a packaging gap, not a kernel result. |
| Termux `am start …` | exit 127, `/system/bin/app_process: not found` | No zygote/ART/app_process; no ActivityManager. |
| `termux-info` | exit 0, partial output; stderr has `getprop: command not found`, `dpkg: command not found` (PATH in that script) and BusyBox `sed` lacking `-z` | The script runs, but the Android environment it queries is absent. |
| `apt-get --version` | exit 1, `Ability to run this command as root has been disabled permanently for safety purposes.` | Termux's own root guard, not a kernel or loader failure. |

No bionic syscall failure was observed. The Unkernel kernel provides the Linux
syscalls these binaries use (execve/mmap/openat/read/write/clone/futex/
nanosleep/signal/klogctl/statfs/9p, …). What it does **not** provide is the
Android kernel and framework surface:

- no binder, ashmem/memfd Android semantics, SELinux policy/AVC, or
  `PROT_*`/`prctl` Android extensions;
- no `init`, property service, `logd`, `servicemanager`;
- no zygote, ART, `app_process`, `dalvik`, JNI app runtime;
- no SurfaceFlinger/HWComposer, gralloc, audio HAL, camera, radio, Wi-Fi
  framework, or `system_server`;
- no `/system` Android system image, APK install path, package manager, or
  Android permissions model;
- no guarantee that a particular APK or native Android app will run; only
  command-line bionic binaries and their shared libraries were tested.

An Android **OS** would need those kernel drivers and userspace daemons. That
is out of scope for this milestone and for the fixed Unkernel kernel. The
honest claim is: *unmodified Android aarch64 bionic command-line binaries can
run on the existing Linux guest when their loader, libc and prefix libraries
are supplied at the paths they expect.*

## Reproduction

```bash
pnpm setup:android            # ~43 MB, pinned URLs/SHA-256, gitignored cache
pnpm test:android-userspace   # boots, mounts, runs, asserts markers/exit codes
pnpm test:android-userspace --report   # also writes results/<timestamp>.json
```

Without the bundle the gate prints a `SKIP android-userspace: …` line and exits
0. `WM_ANDROID_PREFIX=/path/to/prefix` selects a different staged prefix. The
gate parses the ELF headers itself (`e_machine`, `PT_INTERP`, `DT_NEEDED`), so
a glibc binary or a wrong-architecture file fails before boot. Only the scripts
and JSON evidence are committed; the 43 MB cache is ignored by
`.gitignore`'s `.cache/` rule.

## Not measured / next steps

- Newer bionic (Android 10+) loader, including its `linker64 PROGRAM` direct
  invocation mode.
- Real Android applications, GUI (SurfaceFlinger), APK installation, ART/JNI.
- Binder, ashmem, SELinux, property service, `init`, logd.
- GPU/audio/camera/radio, guest networking through the Android stack.
- 32-bit ARM bionic, multi-threaded stress, or long-running workloads.
- Any claim about an Android desktop, Play Store, or a full Android system
  image.
