#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build the host-side Kconfig tools (m4, flex, bison) that the Linux kernel's
# `make *defconfig` needs, into a private prefix, without root.
#
# Why this exists: the WebMachine build VM has clang 21 but no flex/bison/m4
# and no sudo. GCC 15 also cannot build m4 1.4.19's bundled gnulib
# (_GL_ATTRIBUTE_NODISCARD), so build them with clang.
#
# usage: build-kconfig-tools.sh [PREFIX]   (default: .cache/android-kernel/tools/prefix)
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
cache=${WM_ANDROID_CACHE:-$repo/.cache/android-kernel}
prefix=${1:-$cache/tools/prefix}
src="$prefix/src"
jobs=${JOBS:-4}
cc=${CC:-clang}

mkdir -p "$src" "$prefix"
cd "$src"

fetch() { # file url
	if [ ! -f "$1" ]; then
		curl -fsSL --retry 3 -o "$1.part" "$2"
		mv "$1.part" "$1"
	fi
}

build() { # tarball binary
	local tarball=$1 bin=$2 dir
	dir=${tarball%%.tar.*}
	if [ -x "$prefix/bin/$bin" ]; then
		return 0
	fi
	echo "==> building $dir" >&2
	rm -rf "$dir"
	tar xf "$tarball" -C .
	(
		cd "$dir"
		CC=$cc CXX=${CXX:-clang++} MAKEINFO=true HELP2MAN=true \
			./configure --prefix="$prefix" --disable-nls >/dev/null
		make -j"$jobs" >/dev/null
		make install >/dev/null
	)
}

fetch m4-1.4.19.tar.xz https://ftp.gnu.org/gnu/m4/m4-1.4.19.tar.xz
fetch flex-2.6.4.tar.gz https://github.com/westes/flex/releases/download/v2.6.4/flex-2.6.4.tar.gz
fetch bison-3.8.2.tar.xz https://ftp.gnu.org/gnu/bison/bison-3.8.2.tar.xz

build m4-1.4.19.tar.xz m4
build flex-2.6.4.tar.gz flex
PATH="$prefix/bin:$PATH" build bison-3.8.2.tar.xz bison

"$prefix/bin/m4" --version | head -1
"$prefix/bin/flex" --version | head -1
"$prefix/bin/bison" --version | head -1
