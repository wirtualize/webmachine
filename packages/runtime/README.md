# @wirtualize/webmachine-runtime

One lifecycle contract over WebMachine's execution backends.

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
