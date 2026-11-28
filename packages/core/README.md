# @wirtualize/webmachine

The WebMachine runtime SDK. Boot a real Linux machine inside a browser (or
Node) and control its lifecycle, console, processes, disks and snapshots.

```ts
import { WebMachine } from "@wirtualize/webmachine";

const machine = await WebMachine.boot({
  memoryMiB: 256,
  persistence: true,
});

machine.onOutput((text) => process.stdout.write(text));
machine.write("uname -a\n");

const { stdout } = await machine.exec("uname", ["-a"]);
console.log(stdout); // Linux ... aarch64 Linux

await machine.shutdown();
```

## What runs

The default backend is [Unkernel](https://github.com/pithings/unkernel): a real
Linux 7.x kernel compiled to WebAssembly, running unmodified aarch64 Linux
user programs through an emulator with a JIT. The kernel is not emulated;
syscalls, the scheduler, the MMU, ext4, TCP/IP and 9p run as compiled code.

Without a distro image the machine boots Unkernel's base shell (busybox and
the `kw` tools). Pass `distroUrl` to boot Alpine or Debian from an image
served with HTTP Range support.

## Requirements

A browser with JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+) or Node 24+.
Worker mode and SMP need a cross-origin isolated page (COOP/COEP).

## Status

Pre-alpha. See `STATUS.md` and `ARCHITECTURE.md` in the repository root.
