# Embedding and hosting WebMachine

Status: 2026-11-29, package version 0.1.0. This document describes what the
npm packages need from a page, a static host and a Node process. It does not
claim a production-hardened deployment; the measured browser behaviour is in
[`STATUS.md`](../STATUS.md) and the browser constraints in
[`AGENTS.md`](../AGENTS.md).

## Install

```sh
npm install @wirtualize/webmachine            # SDK, Unkernel backend
npm install @wirtualize/webmachine-runtime    # SDK + experimental v64 backend
npm install --global @wirtualize/webmachine-cli
```

All packages are ESM, MIT and require Node 24 or newer for their tooling. The
SDK runs in Node 24+ and in browsers with JSPI. The v64 backend is
browser-only. `unkernel` is an exact pinned dependency and includes the GPL-2.0
kernel wasm; see [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).

## Node and the browser are not the same target

| Concern | Node 24+ | Browser |
| --- | --- | --- |
| Unkernel boot, console, `exec`, disks, snapshots | yes | yes |
| JSPI (`WebAssembly.Suspending`) | Node 24 has it | required; Chrome/Edge 137+, Firefox 153+, Safari 27+ |
| COOP/COEP, `SharedArrayBuffer`, worker SMP | n/a | optional for boot; required for shared transport and SMP |
| IndexedDB persistence | no; the SDK reports `persistence.enabled: false` | yes, with a one-tab Web Locks guard |
| Framebuffer, input, audio, WebGPU presentation | no | yes, feature-detected |
| v64 x86-64 backend | no | yes, with pinned local assets |

The same `WebMachine` API is used in both, but browser-only capabilities are
reported as unavailable in Node rather than emulated. A Node program should not
assume a framebuffer or IndexedDB.

### Minimal Node embed

```js
import { WebMachine } from "@wirtualize/webmachine";

const machine = await WebMachine.boot({ memoryMiB: 256 });
machine.onOutput((text) => process.stdout.write(text));
const { stdout } = await machine.exec("uname", ["-m"]);
console.log(stdout.trim()); // aarch64
await machine.shutdown();
```

No headers or asset server are involved: Unkernel's wasm is loaded from the
installed `unkernel` package.

### Minimal browser embed

```ts
import { WebMachine } from "@wirtualize/webmachine";

// Boot does not require isolation, but SMP and the zero-copy transport do.
if (!WebMachine.crossOriginIsolated()) {
  console.warn("no COOP/COEP: worker SMP and SharedArrayBuffer are unavailable");
}

const machine = await WebMachine.boot({
  memoryMiB: 256,
  persistence: true,
  distroUrl: "/distros/alpine.erofs", // optional; base shell without it
});
machine.onOutput((text) => terminal.write(text));
```

JSPI cannot be polyfilled. Let `WebMachine.boot()` fail with its explicit
support error (or inspect `machine.support` after a successful boot) instead of
assuming a browser feature.

## Required hosting headers

For a cross-origin isolated page, send at least:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: cross-origin
```

- **COOP/COEP** make `crossOriginIsolated === true`, which enables
  `SharedArrayBuffer`, Unkernel's shared-memory transport and worker SMP. Boot
  on the main thread works without them; `?worker=1` falls back to a
  message-based transport, and SMP requires both isolation and `worker: true`.
- **COEP: require-corp** also applies to every cross-origin subresource:
  distro images, fonts, iframes and the v64 ISO must be same-origin, send
  `Cross-Origin-Resource-Policy: cross-origin`, or be fetched with CORS.
  `Cross-Origin-Embedder-Policy: credentialless` is a possible alternative,
  but it was **not** measured by this project; test it before relying on it.
- The v64 backend does not need COOP/COEP for a single CPU. Keep the headers
  anyway if the same origin also serves the Unkernel app.
- Do not enable COOP/COEP on an origin that embeds third-party pages you do not
  control; the isolation is origin-wide.

Example nginx location:

```nginx
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy require-corp always;
add_header Cross-Origin-Resource-Policy cross-origin always;
```

The demo's Vite config (`apps/web/vite.config.ts`) sets the same headers for
`dev` and `preview`. A static host must set them itself; a build does not bake
headers into files.

## Static asset layout

Only the Unkernel wasm is required for the base shell. Distro images and v64
firmware/media are separate, gitignored assets that the host must provide.

| URL in the demo | Content | Required? |
| --- | --- | --- |
| emitted next to `unkernel`'s entry | `unkernel.wasm` (11,328,192 bytes; 10.8 MiB) | yes for Unkernel |
| emitted next to `unkernel`'s entry | `virgl.mjs` / `virgl.wasm` (487,639 bytes) | only with `gl: true` |
| emitted next to `unkernel`'s entry | `kwvk-naga.wasm` (1,390,516 bytes) | only with the Vulkan path |
| `/distros/alpine.erofs` | Alpine 3.24.4 erofs (4,046,848 bytes) | optional; base shell otherwise |
| `/distros/debian.erofs` | Debian erofs (~78 MB) | optional; GL/Wine gates |
| `/kernels/unkernel-smp.wasm` | SMP kernel bundle | only for `cpus > 1` |
| `/v64/build/libv86.js` | pinned v64 browser bundle (957,632 bytes) | v64 only; classic script |
| `/v64/build/v86.wasm` | pinned v64 wasm (2,941,336 bytes) | v64 only |
| `/v64/build/v86-bochs-vga.js` | VGA adapter (44,376 bytes) | v64 text VGA |
| `/v64/build/v86-tpm.js`, `/v64/build/libtpms.wasm` | TPM 2.0 plugin/module | v64 TPM only |
| `/v64/bios/seabios.bin`, `vgabios.bin` | SeaBIOS + VGA BIOS | v64 BIOS boot |
| `/v64/bios/ovmf-code.fd`, `ovmf-vars.fd` | OVMF firmware + variables | v64 UEFI |
| `/v64/bios/ovmf-secure-code.fd`, `ovmf-vars-ms.fd` | Secure Boot firmware/keys | v64 Secure Boot option |
| `/v64/alpine.iso` | Alpine virt x86_64 ISO (69,206,016 bytes) | v64 lab |
| `.wmi` containers | user-provided machine definitions | only for `--image`/uploads |

In this repository `pnpm setup` fetches and checksums the distro images,
`pnpm setup:smp` the SMP kernel, and `pnpm setup:v64` + `pnpm setup:v64-demo`
build and stage the v64 tree into `apps/web/public/v64/`. Nothing in
`apps/web/public/distros`, `apps/web/public/kernels` or `apps/web/public/v64` is
committed.

The v64 SDK verifies the small artifacts at use time: pass the staged manifest's
`sha256` values as `artifacts.*Sha256` and the SDK fetches and hashes them before
constructing v64, then hands the checked bytes to v64 as buffers or `blob:` URLs.
If the page has a CSP, allow `blob:` in `script-src`, `worker-src` and
`connect-src` for those in-memory URLs. `libv86.js` itself runs before the SDK
and cannot be runtime-verified. The ISO is Range-streamed and labelled
recorded-not-verified by default; `iso.verify: true` downloads it whole, checks
size + SHA-256, and holds it in memory (refused above `iso.verifyMaxMiB`, 128
MiB by default).

When a bundler processes `@wirtualize/webmachine`, `unkernel` resolves its wasm
with `new URL("./unkernel.wasm", import.meta.url)`. Keep `unkernel` out of the
dependency optimizer (the demo uses `optimizeDeps.exclude: ["unkernel"]`) and
let the bundler emit the asset. If you serve the ESM modules unbundled, copy
`node_modules/unkernel/dist/` next to the module graph and serve those files at
their original relative URLs; do not rename or inline them.

## MIME types

| Extension | Content-Type | Why |
| --- | --- | --- |
| `.wasm` | `application/wasm` | streaming compile and correct caching |
| `.mjs`, `.js` | `text/javascript; charset=utf-8` | ES modules; `libv86.js` is a classic script |
| `.json` | `application/json` | v64 manifest and `distros.json` |
| `.erofs` | `application/octet-stream` | distro image, fetched as bytes |
| `.iso` | `application/octet-stream` | v64 CD-ROM, Range-streamed |
| `.bin`, `.fd` | `application/octet-stream` | SeaBIOS/VGA BIOS/OVMF |
| `.wmi`, `.gz` | `application/octet-stream` | container upload/fetch |
| `.css` | `text/css` | lab pages |

A wrong wasm MIME type is a common cause of slow or failed instantiation. Do not
serve `.erofs` or `.iso` as `text/plain`.

## Range requests and caching

- **Distro `.erofs` and v64 `.iso` need HTTP Range support**:
  `Accept-Ranges: bytes`, `206 Partial Content` and a correct `Content-Range`.
  The v64 gate asserts the default ISO is streamed with `206` responses, not
  fetched whole. Unkernel's distro disk also reads the image with ranges/
  prefetch. `iso.verify: true` is the deliberate exception: it requests the
  whole ISO once to hash it and then boots the in-memory bytes.
- The v64 UEFI path deliberately loads the ISO synchronously (no Range) because
  OVMF's ATAPI driver deadlocks on the lazily loaded CD; keep both `200` and
  `206` paths working.
- Serve `unkernel.wasm` with compression (gzip/brotli). Its uncompressed size
  is 10.8 MiB; the upstream gzip release is ~4.2 MiB.
- Prefer versioned or content-hashed URLs for `unkernel.wasm`, `v86.wasm`,
  `libv86.js` and firmware, then cache them `immutable` for a long time. The
  packages pin `unkernel` and v64 artifacts by version/commit.
- Serve `manifest.json` and `distros.json` with a short cache or `no-cache` so
  a staged asset change is visible. Do not mutate a pinned ISO/erofs URL in
  place; Unkernel drops cached disk state when the image size or ETag changes.
- The v64 browser bundle must load before the SDK module:
  `<script src="/v64/build/libv86.js"></script>` (not `type="module"`), because
  the SDK reads the global `V86` constructor.

## Content Security Policy

The following is a starting point, not a gated configuration. CSP behaviour was
not exercised by this repository's browser tests; verify it in your own app.

```
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'wasm-unsafe-eval';
  worker-src 'self' blob:;
  connect-src 'self';
  img-src 'self' data: blob:;
  style-src 'self' 'unsafe-inline';
```

- `'wasm-unsafe-eval'` is needed for `WebAssembly.compile` and Unkernel's
  runtime JIT. It does not enable JavaScript `eval`.
- `worker-src blob:` is required because Unkernel creates workers from inlined
  Blob URLs.
- `connect-src` must include the origins of distro/ISO/CDN assets, and the
  `ws://`/`wss://` Wisp relay URL when opt-in guest networking is enabled.
- `img-src data:` is for v64 PNG screenshots; `blob:` is for Blob-based image
  loading. Drop either if unused.
- Avoid `script-src 'unsafe-eval'` unless a dependency genuinely needs it.

## Security and honest limits

- Distro images, `.wmi` layers, v64 ISOs and firmware are untrusted input. The
  v64 x86-64 device model is a large attack surface; do not boot untrusted
  images in a privileged origin without isolation.
- The Wisp relay is a proxy. The bundled test relay is development-only; never
  expose it publicly.
- v64 Secure Boot is wired but not gated (no signed media is committed), and
  TPM state is in memory. Do not present either as a root of trust.
- The SDK runs locally. There is no remote execution or cloud fallback.
- **IndexedDB is evictable by default.** A persistent v64 disk or a durable
  snapshot can be discarded by the browser under storage pressure. Call
  `navigator.storage.persist()` before creating a disk-backed machine and
  report whether it was granted; `WebMachine`/`V64Machine` cannot make storage
  durable on their own. A long Windows install lost a 4.2 GB disk at 97% of the
  apply phase to exactly this. In a controlled lab, launching Chromium with
  `--unlimited-storage` avoids the quota policy; it is not a user-facing
  setting and it does not protect against a full host disk. See
  `apps/web/src/storage.ts` and the Windows evidence in `experiments/windows/`.

## Package contents and sizes

Measured on 2026-11-29 with `pnpm pack:check` (npm tarballs, gzip):

| Package | Packed | Unpacked | Files | Contents |
| --- | ---: | ---: | ---: | --- |
| `@wirtualize/webmachine` | 35.6 KiB | 130.4 KiB | 31 | `dist/` JS + `.d.ts` + maps, README, LICENSE |
| `@wirtualize/webmachine-v64` | 43.1 KiB | 153.9 KiB | 35 | same layout; no emulator/BIOS/ISO |
| `@wirtualize/webmachine-runtime` | 4.4 KiB | 12.9 KiB | 7 | `dist/index.js`, types, README, LICENSE |
| `@wirtualize/webmachine-cli` | 33.8 KiB | 151.3 KiB | 19 | `dist/` CLI, README, LICENSE |
| **total** | **116.9 KiB** | **448.6 KiB** | **92** | excludes the `unkernel` dependency |

Those numbers cover only these four tarballs. A real install also brings
`unkernel` (its `dist/unkernel.wasm` alone is 10.8 MiB), plus optional distro
images and v64 media. The packed numbers are local npm tarballs, not CDN
download sizes; a registry mirror may add transfer encoding overhead.

`node scripts/check-packages.mjs` prints this report, and
`node scripts/check-install.mjs` (`pnpm check:install`) packs and extracts the
tarballs into an empty project, imports the SDK and both runtime backends, and
runs `wm --version` without network access.
