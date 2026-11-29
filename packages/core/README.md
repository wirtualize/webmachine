# @wirtualize/webmachine

The WebMachine runtime SDK. Boot a real Linux machine inside a browser (or
Node) and control its lifecycle, console, processes, disks and snapshots.
MIT, ESM only.

## Install

```sh
npm install @wirtualize/webmachine
# or: pnpm add @wirtualize/webmachine
```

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

## Persistent disk and snapshots

Inline browser boot with the bundled kernel opens the IndexedDB data disk in
the SDK (`openDataDisk()` from `unkernel/web`) and passes the `CowDisk` to
Unkernel. `machine.persistence` reports whether that disk is genuinely
persistent, any `notice`, and `snapshot: true` when the SDK holds the disk.
Worker mode and custom kernels leave the disk to the backend and report
`snapshot: false`.

A snapshot records every disk's identity and write generation. `snapshot()`
seals the data disk and waits for its IndexedDB commit before resolving, so a
file the guest synced is in the snapshot and the stored generation matches.

```ts
const machine = await WebMachine.boot({ memoryMiB: 256, persistence: true });
await machine.exec("sh", ["-c", "echo hello > note; sync"]);

const disk = machine.dataDisk; // keep the exact CowDisk
const bytes = await machine.snapshotBytes({ stop: true });

// Same session: reuse the sealed disk.
const resumed = await WebMachine.restoreBytes(bytes, {
  persistence: true,
  dataDisk: disk,
});

// After a reload: reopen the same IndexedDB store. This only succeeds while no
// boot or other writer advanced the disk generation since the snapshot.
const reopened = await WebMachine.restoreBytes(bytes, { persistence: true });
```

To store less, encode the same snapshot as a gzip container:

```ts
const stored = await machine.snapshotCompressedBytes({ stop: true });
const resumed = await WebMachine.restoreCompressedBytes(stored, { persistence: true });
// Or accept either format (raw snapshots from older builds included):
const either = await WebMachine.restoreBytes(stored, { persistence: true });
```

A compressed snapshot starts with `KWZIP01\n` (container version 1, gzip
codec, raw length), never the raw `KWSNAP1\n` magic.
`WebMachine.restoreCompressedBytes()` is strict and rejects raw bytes;
`restoreBytes()` detects and decompresses either format.
`machine.capabilities.snapshotCompression` says whether this runtime has
`CompressionStream`/`DecompressionStream`. Compression is CPU-bound and swaps
the whole raw encoding for a smaller buffer on the calling thread;
decompression needs the complete container, allocates the full raw snapshot,
and a restore still requires the same kernel build and devices.

For storage that should not hold one large value, split the finished container
into bounded chunks with a manifest (storage chunking, not a streaming encoder):

```ts
import { joinSnapshotChunks, splitSnapshotChunks } from "@wirtualize/webmachine";

const { manifest, chunks } = await splitSnapshotChunks(stored, { chunkBytes: 4 * 1024 * 1024 });
// Store `manifest` (JSON) and chunks[index] under your own keys.
const bytes = await joinSnapshotChunks(manifest, chunks);
const resumed = await WebMachine.restoreBytes(bytes, { persistence: true });
```

Chunk `i` is a contiguous slice of the same `KWZIP01` container, so a join
reproduces it byte for byte. The manifest records the container size, chunk
size/count, a SHA-256 of the whole container and one per chunk; a missing,
reordered, duplicated or damaged chunk is rejected with its index. The default
chunk size is 4 MiB (4 KiB–64 MiB allowed). Chunking does not reduce the
encoder's peak memory: Unkernel still encodes the whole machine and gzip still
compresses the whole container before the split, and a join needs the complete
container. A missing chunk invalidates the snapshot.

With `persistence: true` and no `dataDisk`, Unkernel's own check rejects a
disk that changed after the snapshot; the SDK surfaces that error rather than
retrying with another disk. An in-session resume needs the object; a reload
resume additionally needs the app not to boot the persistent disk first.
`machine.closeDataDisk()` closes the SDK-held store when the machine is
stopped. Worker-mode restore with persistence is refused explicitly.

Requires `?persist=1` (or `persistence: true`) and a browser with IndexedDB.

## Requirements

A browser with JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+) or Node 24+.
Worker mode and SMP need a cross-origin isolated page (COOP/COEP). Browsers
also need the Unkernel wasm asset served as `application/wasm`; production
headers, asset layout, caching and CSP notes are in
[`docs/embedding.md`](https://github.com/wirtualize/webmachine/blob/main/docs/embedding.md).

The package is a bundler-friendly ESM module: `unkernel` resolves its kernel
wasm with `new URL("./unkernel.wasm", import.meta.url)`, so keep `unkernel`
out of a dependency optimizer that would rewrite that URL (the demo's Vite
config sets `optimizeDeps.exclude: ["unkernel"]`). Distro images and v64
firmware/ISO files are not included in this package.

## Status

Pre-alpha. See
[`STATUS.md`](https://github.com/wirtualize/webmachine/blob/main/STATUS.md) and
[`ARCHITECTURE.md`](https://github.com/wirtualize/webmachine/blob/main/ARCHITECTURE.md).
