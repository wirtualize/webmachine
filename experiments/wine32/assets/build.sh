#!/bin/sh
# Rebuild the 32-bit x86 PE fixture with zig 0.16.0 (i686-windows-gnu).
#
#   zig cc -target x86-windows-gnu ... -o x86-32.exe
#
# Only KERNEL32.dll is imported. The gate rejects the PE unless the COFF
# Machine field is 0x014c (IMAGE_FILE_MACHINE_I386).
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-zig}
"$ZIG" cc -target x86-windows-gnu -Os -s -nostdlib \
	-Wl,--entry=entry -lkernel32 -o x86-32.exe echo32.c
# PE: 'MZ', e_lfanew at 0x3c, 'PE\0\0', then Machine at +4.
lfanew=$(od -An -j 60 -N 4 -tu4 x86-32.exe | tr -d ' ')
sig=$(od -An -j "$lfanew" -N 4 -tx1 x86-32.exe | tr -d ' \n')
mach=$(od -An -j $((lfanew + 4)) -N 2 -tx1 x86-32.exe | tr -d ' \n')
[ "$sig" = "50450000" ] || { echo "not a PE: signature $sig" >&2; exit 1; }
[ "$mach" = "4c01" ] || { echo "PE machine is $mach, expected 4c01 (i386)" >&2; exit 1; }
echo "PE machine 0x$mach (i386)"
sha256sum x86-32.exe
