# @wirtualize/webmachine-runtime

One lifecycle contract over WebMachine's execution backends. MIT, ESM only.

## Install

```sh
npm install @wirtualize/webmachine-runtime
```

This installs both backend packages and the pinned `unkernel` dependency:
`@wirtualize/webmachine` (aarch64 Unkernel) and
`@wirtualize/webmachine-v64` (experimental full-system x86-64). Node 24+ is
required by the package metadata; the v64 backend itself is browser-only.

```ts
import { bootMachine } from "@wirtualize/webmachine-runtime";

const machine = await bootMachine({
  backend: "unkernel",
  spec: { memoryMiB: 256, persistence: true },
});

machine.onOutput((text) => process.stdout.write(text));
const { stdout } = await machine.exec("uname", ["-a"]);
await machine.stop();
```

For the experimental x86-64 backend, pass `backend: "v64"` and its spec
(browser-only; see `@wirtualize/webmachine-v64`). The adapter normalizes
console text, `exec` (`stderr` is empty because the v64 serial shell merges
streams) and `stop`. Capabilities and stats remain backend-specific and are
reported unchanged — Unkernel is compiled-wasm Linux, v64 is a full-system PC.

This package is intentionally thin. It exists because both backends are real
and callers need one lifecycle; it does not hide their differences.

## What is experimental

The v64 path is a Stage 1 MVP: it needs a browser, a pinned
`build/libv86.js` loaded before the SDK, and a staged x86-64 ISO plus BIOS
files. It is one CPU, text-mode VGA, serial-shell `exec` (stderr merged), and
has no persistence, network, snapshot or PTY. It is **not** a Windows, DOS or
gaming claim. See
[`packages/v64/README.md`](https://github.com/wirtualize/webmachine/blob/main/packages/v64/README.md).

The Unkernel path is the production backend and runs in Node 24+ and browsers
with JSPI. Browser hosting requirements, COOP/COEP, MIME types and asset layout
are documented in
[`docs/embedding.md`](https://github.com/wirtualize/webmachine/blob/main/docs/embedding.md).
