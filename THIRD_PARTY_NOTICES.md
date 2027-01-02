# Third-party notices

WebMachine's original code is MIT (see `LICENSE`). It builds on the following
software and artifacts. This file records provenance; it is not a substitute
for the upstream license texts shipped with each package.

## Unkernel

- Project: https://github.com/pithings/unkernel
- npm package: `unkernel@0.2.0-261127-3b71fa5` (pinned in `packages/core/package.json`)
- SDK and page: MIT, Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
- Kernel bundle (`unkernel.wasm`): GPL-2.0, containing:
  - Linux 7.3 (GPL-2.0) plus Unkernel's `arch/wasm` patches, derived in part
    from linux-wasm by Joel Severin
  - BusyBox 1.37.0 (GPL-2.0), from Alpine's `busybox-static`
  - Unkernel's kernel-side devices, drivers and build glue
- Guest GL (`virgl.mjs`, `virgl.wasm`): GPL-2.0-or-later module wrapping
  virglrenderer (MIT, Mesa-derived), Emscripten runtime (MIT), musl (MIT) and
  compiler-rt (Apache-2.0 WITH LLVM-exception). Loaded only when the SDK is
  asked for guest GL (`gl: true`), and on the guest's first GL use or an
  explicit `load()`. WebMachine wires it; it does not modify it.
- Source for the exact binaries: https://github.com/pithings/unkernel at tag
  `v0.2.0-261127-3b71fa5`, including `kernel/patches/linux`,
  `guest/base/pins.sh` and `THIRD-PARTY.md` in the npm package.

WebMachine consumes the SDK as a dependency and does not modify the kernel.
The compiled kernel is a separate GPL-2.0 work. If a build distributes the
demo with the kernel bundled, it must also make the corresponding source
available; the upstream repository and tag above satisfy that offer. The npm
package ships `LICENSE`, `LICENSE-MIT` and `THIRD-PARTY.md`.

## Alpine Linux image

`alpine.erofs` is not committed to this repository. `scripts/fetch-distro.mjs`
downloads it from the Unkernel release, verifies its SHA-256 against
`distros.json`, and stores it under the gitignored
`apps/web/public/distros/`. Alpine Linux is licensed under the terms of its
constituent packages (predominantly MIT, BSD, GPL, LGPL and Apache-2.0); see
https://alpinelinux.org/ and the image's package database. Debian images, if
fetched, carry Debian's respective licenses. The guest-GL evidence uses
Unkernel's `debian.erofs` (Debian 13.7, downloaded the same way, SHA-256
verified) and installs Debian's Mesa packages at runtime; neither is
committed.

`tests/guest-gl/glframe.c` is WebMachine code (MIT). It is compiled into an
aarch64 probe with zig or `aarch64-linux-gnu-gcc`; the binary is not committed.

## Runtime and development dependencies

| Project | Version | License | Use |
| --- | --- | --- | --- |
| @xterm/xterm | 6.0.0 | MIT | terminal emulator |
| @xterm/addon-fit | 0.11.0 | MIT | terminal sizing |
| Vite | 7.x | MIT | dev server and bundler |
| TypeScript | 5.9.x | Apache-2.0 | compiler |
| Playwright | 1.65.1 | Apache-2.0 | browser tests |
| @mercuryworkshop/wisp-js | 0.5.3 | LGPL-3.0-or-later | development/test Wisp relay only; not bundled |
| pnpm | 12.x | MIT | package manager |

## v64 x86-64 experiment and SDK MVP (not vendored)

`experiments/v64/` and `packages/v64/` download and build v64 at a pinned
commit; its source, Wasm, browser bundle and BIOS are **not committed**
(`experiments/v64/.cache/` is ignored). The adapter, SDK, harness, server
wrapper and tests are WebMachine code (MIT):

- v64: https://github.com/speedyHKjournalist/v64, BSD-2-Clause, copyright the
  v86/v64 contributors. The spike harness and server are WebMachine code.
  `patches/v64/` contains WebMachine's modifications to v64, offered under the
  same BSD-2-Clause terms (text in `patches/v64/LICENSE.v64`).
- SeaBIOS and SeaVGABIOS: LGPLv3, from the v64 `bios/` directory.
- OVMF/edk2 (including the Secure Boot build): BSD-2-Clause-Patent, from the
  v64 `bios/` directory. `ovmf-vars-ms.fd` also carries Microsoft's Secure
  Boot objects (BSD-2-Clause-Patent).
- libtpms 0.10.2 and OpenSSL 3.5.9, compiled into `bios/libtpms.wasm` by
  v64's `tools/libtpms/build.sh`; licence texts are in v64's
  `bios/LIBTPMS-LICENSES.txt`. The TPM plugin (`build/v86-tpm.js`) is v64
  source under BSD-2-Clause.
- Alpine Linux 3.24.0 virt and standard x86_64 ISOs: downloaded from the
  official Alpine mirror and SHA-256 verified; not redistributed here.
  Alpine's own package licenses apply.
- Closure Compiler (build-time jar, Apache-2.0) is downloaded by the setup
  script; it is not distributed with WebMachine.

## Wine experiment (downloaded, not vendored)

`experiments/wine/` and `experiments/fex/` install packages inside a guest at
run time; no Wine, Hangover, FEX, Box64 or Windows binary is committed.

- Hangover 11.16: https://github.com/AndreRH/hangover, LGPL-2.1-or-later.
- Wine 10/11: https://gitlab.winehq.org/wine/wine, LGPL-2.1-or-later.
- FEX-Emu: https://github.com/FEX-Emu/FEX, MIT (bundled in Hangover as
  `libarm64ecfex.dll` in this experiment).
- Box64: https://github.com/ptitSeb/box64, MIT.
- DXVK (present in the Hangover tarball, unused): zlib.
- Debian's `wine`, `wine64:amd64`, `libwine` and `box64` packages carry their
  Debian copyright files; they are installed into a guest data disk, not
  redistributed.

## Research references (no code incorporated yet)

v86 (BSD-2-Clause), Aero (MIT), FEX-Emu (MIT), Box64 (MIT), QEMU (GPL-2.0),
wgpu/Naga (MIT/Apache-2.0), Wine (LGPL-2.1+), Proton (various), DXVK (zlib),
VKD3D-Proton (LGPL-2.1). Any future incorporation must add its notice here and
respect its license; GPL components must not be silently linked into
MIT-licensed deliverables.

## MIT license text

```
Copyright (c) 2026 Pooya Parsa and other Unkernel contributors
Copyright (c) 2026-2027 Wirtualize contributors
Copyright (c) 2014-2026 xterm.js contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
