# Android-feature Linux kernel on WebAssembly (`arch/wasm`)

2026-11-30 · branch `feat/android-wasm-kernel` · **kernel-compatibility
milestone, not an Android userspace claim**

A custom Linux **7.3.4+** kernel built with unkernel's `arch/wasm` port
(aarch64 ELF user mode on kwemu, all in one wasm module) with an Android config
fragment merged in. It boots in Node in about **0.4 s** and its aarch64 probe
shows the Android kernel surface is present and functional at the driver
level: binder/binderfs (version 8, mmap, `BINDER_WRITE_READ`,
`BINDER_CTL_ADD`), SELinux (`selinuxfs`, permissive, no policy), `memfd_create`,
ext4/overlay/tmpfs mounts, FUSE and dm-verity (target 1.13.0 registered),
configfs, dma-buf heaps and sync files.

This does **not** run Android: there is no Android init, property service,
servicemanager, zygote, ART, SurfaceFlinger or APK. It proves that the kernel
side of that list can be built and booted as wasm; the userspace boundary is
listed at the end.

## Provenance

| Piece | Pin |
| --- | --- |
| unkernel | tag `v0.2.0-261127-3b71fa5` (`https://github.com/pithings/unkernel`) |
| Linux | `7595a62d45ee1a2297eafa5f2ef5d0a45142d84d` (v7.3.4) + 56 `kernel/patches/linux` commits, branch `kw-arm64-user` |
| wasm-ld | LLVM `llvmorg-22.1.8` + 3 `kernel/patches/llvm` patches (linker scripts, `--no-stack-first`, data segments) |
| Binaryen | 133 (`wasm-opt`, 32-bit memory lowering) |
| Toolchains | clang 21.1.8 (host and kernel), Zig 0.16.0 (kwemu + guest binaries), Node 24.22 |
| Kernel config | `kw_defconfig` + `scripts/android/kw_android.config` |

Nothing from the kernel tree, LLVM or the generated images is committed. The
build cache is `.cache/android-kernel/` (gitignored).

## Reproduce

```sh
# prerequisites: clang >= 21, Zig 0.16, Node >= 24, git, make, cmake, ninja,
# python3, curl; /usr/sbin/mke2fs (e2fsprogs). No root needed.
JOBS=4 ZIG=/path/to/zig scripts/build-android-kernel.sh
```

The script clones unkernel at the pinned tag, builds the patched `wasm-ld`,
fetches Linux 7.3.4 and applies the 56 patches, installs
`scripts/android/kw_android.config`, configures `kw_defconfig` +
`kw_android.config`, builds the UP kernel and its 32-bit-memory lowering,
builds the base initramfs and the bundle, makes the aarch64 probe initramfs and
a 16 MiB ext4 test disk, boots the bundle in Node with that initramfs and
checks the probe result. Logs land in `.cache/android-kernel/logs/` (boot log
in `probe/boot.log`); the script prints the probe output and exits non-zero if
the probe fails.

Tools the build VM did not have are handled explicitly (all failures observed
here, not hypothetical):

- **No host `ld.lld`**: the unkernel script configures LLVM with
  `-DLLVM_USE_LINKER=lld` and Linux's top Makefile adds `-fuse-ld=lld` for
  Kbuild host programs. The script rewrites the former to `bfd` and exports
  `HOSTLDFLAGS=-fuse-ld=bfd`. The kernel itself still links with the patched
  LLVM 22 `wasm-ld`.
- **No flex/bison/m4**: `scripts/android/build-kconfig-tools.sh` builds m4
  1.4.19, flex 2.6.4 and bison 3.8.2 into the cache with `CC=clang`. GCC 15
  (the host default) fails on m4's bundled gnulib
  (`_GL_ATTRIBUTE_NODISCARD` in `gl_oset.h`); clang builds them.
- **No host LLVM binutils on PATH**: `kernel/build.sh toolchain` expects
  `llvm-ar`, `llvm-nm`, … from `real_bin`; the cache symlinks
  `/usr/lib/llvm-21/bin/*` into `vendor/toolchain/bin/`. The kernel only needs
  the linker and clang from there.

Measured on this VM (6 vCPU, 15 GiB, `JOBS=4`, another browser VM running):

| Step | Time |
| --- | --- |
| LLVM 22 + patched `wasm-ld` (cold, clang 21, binutils host link) | ~28 min |
| Linux tree fetch (~2.1 GB shallow) + 56 patches | ~1 min |
| configure `kw_defconfig` + `kw_android.config` | ~2 s |
| first kernel build (`vmlinux`) | 4 min 16 s |
| 32-bit lowering (`wasm-opt`) | 8 s |
| rebuild after the SELinux/FRAME_WARN config change | 3 min 10 s |
| boot + probe + poweroff (wall, Node included) | **0.36–0.38 s** |

Sizes: `vmlinux` 9,854,955 B (wasm64), `vmlinux32.wasm` **9,025,952 B**,
bundle `unkernel.wasm` 10,603,312 B (kernel 8.6 MiB + 1.5 MiB initramfs). The
stock `vmlinux32.wasm` measured in unkernel's docs is ~6.83 MB, so the Android
surface adds ~2.2 MB (SELinux + audit + binder + device-mapper + crypto). The
UP kernel builds without compiler warnings.

## Config fragment

`scripts/android/kw_android.config` is merged over `kw_defconfig`
(`make ARCH=wasm kw_defconfig kw_android.config`). All 30 options are present
in the final `.config` exactly as written:

```
CONFIG_ANDROID_BINDER_IPC=y
CONFIG_ANDROID_BINDERFS=y
CONFIG_ANDROID_BINDER_DEVICES="binder,hwbinder,vndbinder"
CONFIG_MEMFD_CREATE=y
CONFIG_SECURITY=y
CONFIG_SECURITY_NETWORK=y
CONFIG_SECURITYFS=y
CONFIG_AUDIT=y
CONFIG_SECURITY_SELINUX=y
CONFIG_LSM="landlock,lockdown,yama,loadpin,safesetid,selinux,ipe,bpf"
CONFIG_DEFAULT_SECURITY_SELINUX=y
CONFIG_SECURITY_SELINUX_BOOTPARAM=y
CONFIG_SECURITY_SELINUX_DEVELOP=y
CONFIG_SECURITY_SELINUX_AVC_STATS=y
CONFIG_EXT4_FS=y
CONFIG_EXT4_FS_SECURITY=y
CONFIG_FUSE_FS=y
CONFIG_OVERLAY_FS=y
CONFIG_TMPFS=y
CONFIG_TMPFS_POSIX_ACL=y
CONFIG_CONFIGFS_FS=y
CONFIG_MD=y
CONFIG_BLK_DEV_DM=y
CONFIG_DM_VERITY=y
CONFIG_CRYPTO=y
CONFIG_CRYPTO_SHA256=y
CONFIG_DMABUF_HEAPS=y
CONFIG_DMABUF_HEAPS_SYSTEM=y
CONFIG_SYNC_FILE=y
CONFIG_FRAME_WARN=3200
```

Kconfig traps found (each would silently drop or disable a feature):

- `CONFIG_BLK_DEV_DM` is inside `if MD` in `drivers/md/Kconfig`; without
  `CONFIG_MD=y` both it and `DM_VERITY` vanish from `.config`.
- `DM_VERITY` selects `CRYPTO_HASH`/`CRYPTO_LIB_SHA256` but not the crypto
  menu or the SHA-256 implementation; `CONFIG_CRYPTO=y` and
  `CONFIG_CRYPTO_SHA256=y` are explicit.
- `CONFIG_LSM` is a string that `olddefconfig` keeps from the previous pass.
  The defconfig pass runs with `SECURITY` off, writes the DAC-only list, and
  enabling `SECURITY_SELINUX` in the merged fragment does **not** add selinux;
  SELinux then never initializes (no selinuxfs, silent dmesg). The fragment
  sets the list explicitly. This was observed: the first boot had
  `CONFIG_SECURITY_SELINUX=y` but no SELinux messages and no selinuxfs.
- `binder_ioctl_write_read` is 3104 bytes of stack with clang's wasm backend
  (each variadic call gets its own 16-byte slot), 32 over the base
  `FRAME_WARN=3072`; the fragment raises it to 3200 so the kernel stays
  warning-free.

Not available in this tree (checked by symbol search, not assumed):

| Option | Why |
| --- | --- |
| `CONFIG_ASHMEM` | removed upstream with `drivers/staging/android` (v5.18); Android's libcutils uses `memfd_create` now |
| `CONFIG_ION` | removed upstream; `CONFIG_DMABUF_HEAPS` is the replacement |
| `CONFIG_ANDROID` | no such symbol; Android is a Kconfig menu (`drivers/android/Kconfig`), not an option |
| `CONFIG_ANDROID_BINDER_IPC_RUST` | needs `RUST`, which `kw_defconfig` does not enable |

`CONFIG_ANDROID_BINDERFS=y` also changes the built-in binder path: `binder.c`
only creates the legacy `/dev/binder`, `/dev/hwbinder`, `/dev/vndbinder` misc
nodes when `CONFIG_ANDROID_BINDERFS` is **off** (`if
(!IS_ENABLED(CONFIG_ANDROID_BINDERFS) && …)`). With binderfs on, those devices
are created by mounting binderfs; this boot therefore proves binderfs, and
`/dev/binder` absence is expected, not a failure.

## Boot evidence

Bundle `vendor/build/bundle/unkernel.wasm`, probe initramfs appended to the
base `base.cpio`, `--disk` 16 MiB ext4, `--mem 1024 --no-net`:

```
Linux unkernel 7.3.4+ #fce9464c29d2 Tue Nov 24 17:43:08 UTC 2026 aarch64 Linux
Linux version 7.3.4+ (unkernel@unkernel) (Ubuntu clang version 21.1.8, LLD 22.1.8) #fce9464c29d2
Kernel command line: console=hvc0 rdinit=/init
```

`/proc/filesystems` (Android-relevant lines):

```
	nodev	configfs
	nodev	securityfs
	ext4
	fuseblk
nodev	fuse
nodev	overlay
nodev	selinuxfs
nodev	binder
```

`/proc/devices`: `10 misc`, `253 binder`, `253 device-mapper`, `254 kwblk`.
`/dev/fuse` is 10:229, `/dev/mapper/control` 10:236.

binderfs:

```
binderfs: mounted
crw------- 1 root root 253,   0 binder-control
crw------- 1 root root 253,   1 binder
crw------- 1 root root 253,   2 hwbinder
crw------- 1 root root 253,   3 vndbinder
binder /dev/binderfs binder rw,relatime,max=1048576 0 0
```

The aarch64 probe (`scripts/android/android-probe.c`, static musl, runs under
kwemu) in the same boot:

```
probe: ok: memfd_create + read/write (memfd)
probe: ok: binderfs mounted on /dev/binderfs
probe: ok: open /dev/binderfs/binder
probe: ok: BINDER_VERSION on /dev/binderfs/binder: 8
probe: ok: open /dev/binderfs/hwbinder
probe: ok: BINDER_VERSION on /dev/binderfs/hwbinder: 8
probe: ok: open /dev/binderfs/vndbinder
probe: ok: BINDER_VERSION on /dev/binderfs/vndbinder: 8
probe: ok: /dev/binderfs/binder: 128 KiB binder mmap
probe: ok: /dev/binderfs/binder: BINDER_WRITE_READ BC_ENTER_LOOPER (4 written)
probe: ok: open /dev/binderfs/binder-control
probe: ok: BINDER_CTL_ADD wmprobe: major 253 minor 8
probe: ok: open /dev/binderfs/wmprobe (device allocated through binderfs)
probe: ok: selinuxfs mounted on /sys/fs/selinux
probe: ok: SELinux enforce=0 (permissive)
probe: ok: device-mapper target verity 1.13.0
probe: ok: device-mapper target striped 1.7.0
probe: ok: device-mapper target linear 1.5.0
probe: ok: device-mapper target error 1.7.0
probe: ok: dm-verity target registered (DM_LIST_VERSIONS)
probe: PASSED (0 failures)
```

SELinux is initialized but there is no policy in this initramfs:
`/sys/fs/selinux/enforce` reads 0 (permissive, `SECURITY_SELINUX_DEVELOP`),
`/sys/fs/selinux/policy` cannot be opened, and dmesg has
`SELinux: Initializing.` / `SELinux: virtual memory is executable by default`.
Enforcing mode needs a compiled policy, which is userspace work.

ext4 on the attached image, overlay over tmpfs, and the dm-verity list:

```
EXT4-fs (wda): mounted filesystem 894571aa-… r/w with ordered data mode
ext4: mounted; /hello: hello from the ext4 test disk
overlay: mounted; lower file: lower
overlay: upper write visible: upper, upper copy: upper
```

## Boundary and next steps

Proven: the wasm kernel builds with the Android driver/security surface, boots
unmodified aarch64 code under kwemu, and the binder driver, binderfs
allocation path, SELinux LSM, memfd, ext4, overlay, FUSE presence and the
dm-verity target are live.

Not proven / not present:

- **No Android userspace**: Android `init`, property service, `servicemanager`,
  `logd`, `zygote`, ART, SurfaceFlinger, HALs and APKs are all absent. The
  initramfs here is unkernel's busybox base plus a static probe.
- **No binder transaction round trip**: the probe opens the devices, mmaps a
  buffer, sends `BC_ENTER_LOOPER` and allocates a device through
  `BINDER_CTL_ADD`; it does not run two processes exchanging a parcel (that
  needs a userspace binder library and two guests processes).
- **No SELinux policy**: permissive only; `enforce=1` and an AVC policy need a
  policy compiled for this kernel and a userspace that can load it.
- **FUSE has no daemon**: `/dev/fuse` and the filesystem type are present;
  mounting a FUSE filesystem needs a server process in the guest.
- **Android network/BPF surface is off** in `kw_defconfig`: no netfilter, no
  `BPF_SYSCALL`, no IPv6, no `KEYS`. `netd`, eBPF programs and some keystore
  paths would need those (each is a config/build decision, not an arch limit).
- **Memory is fixed at boot** (1 GiB here); Android's zygote/ART need more and
  the arch/wasm memory model does not grow.
- **SMP** was not used for this milestone (UP kernel). The fragment does not
  depend on UP/SMP, but the SMP kernel was not built; Android userspace has no
  SMP requirement for the kernel features shown here.

The next real step is not more kernel config: it is Android userspace on top
of this kernel (bionic dynamic linker and libs, a minimal init, property
service, servicemanager/binder library, then zygote), plus a policy and enough
guest RAM. Those are separate milestones.
