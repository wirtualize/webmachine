#!/bin/sh
# Build the ARM64 Windows D3D9 probe (aarch64-windows-gnu) with Zig 0.16.
#
# Native ARM64 Wine avoids Box64/FEX for this fixture. The x86-64
# experiments/d3d9/assets/d3d9-64.exe remains the fallback.
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-$(command -v zig || true)}
if [ -z "$ZIG" ] || ! "$ZIG" version >/dev/null 2>&1; then
	ZIG="$HOME/.local/share/mise/installs/zig/0.16.0/zig"
fi
"$ZIG" cc -target aarch64-windows-gnu -Os -s -Wall \
	-o d3d9-arm64.exe ../../d3d9/assets/d3d9probe.c -ld3d9 -lgdi32 -luser32
lfanew=$(od -An -j 60 -N 4 -tu4 d3d9-arm64.exe | tr -d ' ')
sig=$(od -An -j "$lfanew" -N 4 -tx1 d3d9-arm64.exe | tr -d ' \n')
mach=$(od -An -j $((lfanew + 4)) -N 2 -tu2 d3d9-arm64.exe | tr -d ' ')
machhex=$(printf '%04x' "$mach")
[ "$sig" = "50450000" ] || { echo "not a PE: signature $sig" >&2; exit 1; }
[ "$machhex" = "aa64" ] || { echo "PE machine is $machhex, expected aa64 (ARM64)" >&2; exit 1; }
echo "PE machine 0x$machhex (ARM64)"
sha256sum d3d9-arm64.exe
