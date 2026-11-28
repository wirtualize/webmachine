#!/bin/sh
# Rebuild the x86-64 D3D9 probe with zig 0.16.0 (x86_64-windows-gnu).
#
#   zig cc -target x86_64-windows-gnu ... -ld3d9 -o d3d9-64.exe
#
# Imports KERNEL32.dll, msvcrt.dll, USER32.dll and d3d9.dll. The gate rejects
# the PE unless the COFF Machine field is 0x8664 (IMAGE_FILE_MACHINE_AMD64).
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-$(command -v zig || true)}
if [ -z "$ZIG" ] || ! "$ZIG" version >/dev/null 2>&1; then
	ZIG="$HOME/.local/share/mise/installs/zig/0.16.0/zig"
fi
"$ZIG" cc -target x86_64-windows-gnu -Os -s -Wall \
	-o d3d9-64.exe d3d9probe.c -ld3d9 -lgdi32 -luser32
# PE: 'MZ', e_lfanew at 0x3c, 'PE\0\0', then Machine at +4.
lfanew=$(od -An -j 60 -N 4 -tu4 d3d9-64.exe | tr -d ' ')
sig=$(od -An -j "$lfanew" -N 4 -tx1 d3d9-64.exe | tr -d ' \n')
mach=$(od -An -j $((lfanew + 4)) -N 2 -tu2 d3d9-64.exe | tr -d ' ')
machhex=$(printf '%04x' "$mach")
[ "$sig" = "50450000" ] || { echo "not a PE: signature $sig" >&2; exit 1; }
[ "$machhex" = "8664" ] || { echo "PE machine is $machhex, expected 8664 (x86-64)" >&2; exit 1; }
echo "PE machine 0x$machhex (x86-64)"
sha256sum d3d9-64.exe
