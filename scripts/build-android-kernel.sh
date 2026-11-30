#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build an Android-feature aarch64 Linux kernel as a WebAssembly module with
# unkernel's arch/wasm tree, then boot it and prove the Android kernel surface
# is present (binder, binderfs, SELinux, memfd, ext4/fuse/overlay, dm-verity).
#
# This is a kernel-compatibility milestone. It does NOT run Android userspace:
# no init/zygote/ART/SurfaceFlinger/APKs. See docs/research/android-wasm-kernel.md.
#
# Everything large goes under $WM_ANDROID_CACHE (default .cache/android-kernel,
# gitignored): the unkernel checkout, the Linux 7.3.4 tree with the arch/wasm
# patches, the patched wasm-ld, the kernel build, the probe initramfs and the
# ext4 test disk. Nothing is committed.
#
# usage: scripts/build-android-kernel.sh
# env:   JOBS=4 (default 4), ZIG=/path/to/zig (Zig 0.16), UNKERNEL_SRC=dir,
#        WM_ANDROID_CACHE=dir, UNKERNEL_TAG=tag
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
cache=${WM_ANDROID_CACHE:-$repo/.cache/android-kernel}
jobs=${JOBS:-4}
unkernel=${UNKERNEL_SRC:-$cache/unkernel-src}
tag=${UNKERNEL_TAG:-v0.2.0-261127-3b71fa5}
build=${KW_BUILD:-$cache/build}
linux_base=7595a62d45ee1a2297eafa5f2ef5d0a45142d84d
linux_repo=${LINUX_REPO:-https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git}
logs=$cache/logs
ksrc=$unkernel/vendor/src/linux-wasm-kernel
kout=$build/kernel
zig=${ZIG:-$(command -v zig || true)}
toolchain_tools=$cache/tools/prefix

mkdir -p "$cache" "$logs" "$build"
log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# --- prerequisites ---------------------------------------------------------
clang_major=$(clang --version 2>/dev/null | sed -n 's/.*clang version \([0-9]*\).*/\1/p' | head -1)
[ -n "$clang_major" ] && [ "$clang_major" -ge 21 ] ||
	die "need clang >= 21 (the wasm64 table64 call_indirect path); have ${clang_major:-none}"
[ -n "$zig" ] && [ -x "$zig" ] || die "need Zig 0.16 on PATH or ZIG=/path/to/zig"
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "$node_major" -ge 24 ] || die "need Node >= 24 for the unkernel CLI (have $(node --version 2>/dev/null || echo none))"
for t in git make python3 curl cmake ninja clang; do
	command -v "$t" >/dev/null || die "missing host tool: $t"
done

# --- unkernel checkout -----------------------------------------------------
if [ ! -d "$unkernel/.git" ]; then
	log "cloning unkernel $tag into $unkernel"
	git clone -q --depth 1 --branch "$tag" https://github.com/pithings/unkernel.git "$unkernel"
fi

# Kconfig host tools (no flex/bison/m4 on the build VM).
if ! command -v flex >/dev/null || ! command -v bison >/dev/null || ! command -v m4 >/dev/null; then
	log "building flex/bison/m4 into $toolchain_tools"
	JOBS=$jobs CC=clang "$here/android/build-kconfig-tools.sh" "$toolchain_tools" >"$logs/kconfig-tools.log" 2>&1 ||
		{ cat "$logs/kconfig-tools.log" >&2; die "Kconfig host tools failed"; }
fi
export PATH="$toolchain_tools/bin:$PATH"
export M4=${M4:-$(command -v m4)}

# The unkernel build links Kbuild host programs with -fuse-ld=lld by default
# (Linux Makefile). A host without lld uses binutils instead.
if ! command -v ld.lld >/dev/null; then
	export HOSTLDFLAGS=${HOSTLDFLAGS:--fuse-ld=bfd}
	# The LLVM build itself is configured with -DLLVM_USE_LINKER=lld; build it
	# with binutils when there is no host lld.
	if grep -q -- '-DLLVM_USE_LINKER=lld' "$unkernel/kernel/build.sh"; then
		sed -i 's/-DLLVM_USE_LINKER=lld/-DLLVM_USE_LINKER=bfd/' "$unkernel/kernel/build.sh"
	fi
fi

# --- patched wasm-ld + Binaryen -------------------------------------------
if [ ! -x "$unkernel/vendor/toolchain/bin/wasm-ld" ]; then
	log "building the patched wasm-ld (LLVM 22.1.8 + kernel/patches/llvm)"
	( cd "$unkernel" && JOBS=$jobs ZIG=$zig ./kernel/build.sh toolchain ) >"$logs/toolchain.log" 2>&1 ||
		{ tail -40 "$logs/toolchain.log" >&2; die "toolchain build failed (see $logs/toolchain.log)"; }
fi
if [ ! -x "$unkernel/vendor/toolchain/binaryen/bin/wasm-opt" ]; then
	log "fetching Binaryen (wasm-opt, pinned)"
	( cd "$unkernel" && ./kernel/build.sh binaryen ) >"$logs/binaryen.log" 2>&1 ||
		{ tail -20 "$logs/binaryen.log" >&2; die "Binaryen fetch failed"; }
fi

# --- Linux 7.3.4 + arch/wasm patches --------------------------------------
if [ ! -e "$ksrc/.git" ]; then
	log "fetching Linux $linux_base into $ksrc"
	rm -rf "$ksrc.tmp"
	mkdir -p "$ksrc.tmp"
	git -C "$ksrc.tmp" init -q
	git -C "$ksrc.tmp" remote add origin "$linux_repo"
	git -C "$ksrc.tmp" fetch --depth 1 origin "$linux_base"
	git -C "$ksrc.tmp" checkout -q --detach FETCH_HEAD
	mv "$ksrc.tmp" "$ksrc"
fi
if ! git -C "$ksrc" rev-parse -q --verify kw-arm64-user >/dev/null; then
	log "applying kernel/patches/linux and creating kw-arm64-user"
	git -C "$ksrc" checkout -q --detach "$linux_base"
	git -C "$ksrc" -c user.name=unkernel -c user.email=unkernel@localhost \
		am "$unkernel"/kernel/patches/linux/*.patch
	git -C "$ksrc" checkout -q -b kw-arm64-user
fi

# --- Android config fragment ----------------------------------------------
log "installing scripts/android/kw_android.config"
install -m 644 "$here/android/kw_android.config" "$ksrc/arch/wasm/configs/kw_android.config"

log "configuring the UP kernel (kw_defconfig + kw_android.config)"
mkdir -p "$kout"
make -C "$ksrc" O="$kout" ARCH=wasm \
	LLVM="$unkernel/kernel/tools/fake-llvm/" REAL_LLVM="$unkernel/vendor/toolchain/bin/" \
	CROSS_COMPILE=wasm64-unknown-unknown- HOSTCC=gcc KWEMU= \
	kw_defconfig kw_android.config >"$logs/config.log" 2>&1 ||
	{ tail -40 "$logs/config.log" >&2; die "kernel configure failed"; }

# Every line of the fragment must be in .config as written: Kconfig silently
# drops an option whose dependencies are not met.
check_fragment() {
	local frag=$1 cfg=$2 bad=0 line key have
	{
		printf '%-52s %s\n' "requested (kw_android.config)" ".config"
		while IFS= read -r line; do
			case $line in '' | '#'*) continue ;; esac
			key=${line%%=*}
			have=$(grep -m1 "^${key}=" "$cfg" || true)
			if [ "$have" = "$line" ]; then
				printf '%-52s %s\n' "$key" "$have"
			else
				printf '%-52s MISSING (have: %s)\n' "$key" "${have:-not set}"
				bad=1
			fi
		done <"$frag"
	} | tee "$logs/config-check.txt"
	return "$bad"
}
check_fragment "$here/android/kw_android.config" "$kout/.config" ||
	die "Kconfig dropped an Android option (see $logs/config-check.txt)"

# Options Android kernels normally have that this tree does not offer.
{
	echo
	echo "not available in Linux v7.3.4 (arch/wasm tree):"
	grep -rqsE '^config ASHMEM$' "$ksrc" || echo "  CONFIG_ASHMEM   removed upstream (drivers/staging/android gone since v5.18); memfd replaces it"
	grep -rqsE '^config ION$' "$ksrc" || echo "  CONFIG_ION      removed upstream; dma-buf heaps replace it"
	grep -rqsE '^config ANDROID$' "$ksrc" || echo "  CONFIG_ANDROID  no such symbol; Android is a Kconfig menu (drivers/android/Kconfig)"
} | tee -a "$logs/config-check.txt"

# --- base initramfs, kernel, 32-bit lowering, bundle ----------------------
if [ ! -f "$build/initramfs/base.cpio" ]; then
	log "building the base initramfs"
	( cd "$unkernel" && KW_BUILD="$build" KW_VK=0 KW_VA=0 ZIG=$zig JOBS=$jobs ./guest/build.sh base ) \
		>"$logs/base.log" 2>&1 || { tail -30 "$logs/base.log" >&2; die "base initramfs failed"; }
fi

log "building the UP kernel + bundle (JOBS=$jobs)"
( cd "$unkernel" && KSRC="$ksrc" KOUT="$kout" KW_BUILD="$build" ZIG=$zig JOBS=$jobs \
	./kernel/build.sh kernel ) >"$logs/kernel.log" 2>&1 ||
	{ tail -60 "$logs/kernel.log" >&2; die "kernel build failed (see $logs/kernel.log)"; }
grep -E '^(kernel \(|kernel stamps)' "$logs/kernel.log" | tail -3

# --- probe initramfs and ext4 test disk ----------------------------------
probe=$cache/probe
root=$probe/root
log "building the aarch64 Android probe and its initramfs"
rm -rf "$root"
mkdir -p "$root/usr/bin"
install -m 755 "$here/android/probe-init.sh" "$root/init"
"$zig" cc -target aarch64-linux-musl -mcpu=generic -static -O2 \
	-o "$root/usr/bin/wm-android-probe" "$here/android/android-probe.c"
python3 "$unkernel/guest/tools/mkcpio.py" "$root" "$probe/probe.cpio" >/dev/null
cat "$build/initramfs/base.cpio" "$probe/probe.cpio" >"$probe/android-probe.cpio"

disk=$probe/wmdata.ext4
if [ ! -f "$disk" ]; then
	mkdir -p "$probe/ext4-seed"
	echo "hello from the ext4 test disk" >"$probe/ext4-seed/hello"
	truncate -s 16M "$disk"
	PATH="$PATH:/usr/sbin:/sbin" mke2fs -q -F -t ext4 -L wmdata -d "$probe/ext4-seed" "$disk"
fi

# --- boot -----------------------------------------------------------------
log "booting the wasm kernel with the probe initramfs"
rc=0
( cd "$unkernel" && timeout 420 node js/cli.ts \
	--kernel "$build/bundle/unkernel.wasm" \
	--initrd "$probe/android-probe.cpio" \
	--disk "$disk" --mem 1024 --no-net --timeout 300 ) \
	>"$logs/boot.log" 2>&1 || rc=$?

grep -E '^=== WM-ANDROID-PROBE|^probe: |^--- ' "$logs/boot.log" >&2 || true
grep -q 'WM-ANDROID-PROBE END' "$logs/boot.log" ||
	die "boot did not finish the probe (exit $rc; see $logs/boot.log)"
grep -q '^probe: PASSED' "$logs/boot.log" ||
	die "probe binary reported a failure (see $logs/boot.log)"

log "PASS: Android-feature kernel built and booted; evidence in $logs/boot.log"
