#!/bin/sh
# Rebuild the two 3 KiB PE fixtures with zig 0.16.0 (mingw-w64 targets).
#
#   zig cc -target x86_64-windows-gnu  ... -o x64-42.exe
#   zig cc -target aarch64-windows-gnu ... -o arm64-42.exe
#
# The output only imports KERNEL32.dll, so Wine needs nothing beyond its own
# builtins. Committed hashes (2026-11-28, zig 0.16.0):
#   562f0d1edaf1e371e2ccfc1c7dce75a67ff1cb29c53cbd0d0b70b027a8e8df00  arm64-42.exe
#   2625bd569bf60eb76757b751301bb0b062740b35fde6037285cad2a5f9d4d5cf  x64-42.exe
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-zig}
"$ZIG" cc -target x86_64-windows-gnu -Os -s -nostdlib \
	-Wl,--entry=entry -lkernel32 -o x64-42.exe echo42.c
"$ZIG" cc -target aarch64-windows-gnu -Os -s -nostdlib \
	-Wl,--entry=entry -lkernel32 -o arm64-42.exe echo42.c
sha256sum x64-42.exe arm64-42.exe
