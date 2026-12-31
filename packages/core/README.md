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

Inline browser boot opens the IndexedDB data disk in the SDK (`openDataDisk()`
from `unkernel/web`) and passes the `CowDisk` to Unkernel. For a custom kernel
(`kernelUrl`) the SDK loads that kernel once, reads its `unkernel.datadisk`
template, and passes the compiled module on to `createKernel()`. Worker/SMP
machines let Unkernel build the same data disk inside the worker from the spec
and read its `DiskState` back; Unkernel still opens the same IndexedDB store
and checks the snapshot's disk identity and write generation on restore.
`machine.persistence` reports whether the disk is genuinely persistent, any
`notice`, and `snapshot: true` when a snapshot can record and check it (the
SDK holds the `CowDisk` inline; the worker checks it in worker mode).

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
`CompressionStream`/`DecompressionStream`. Compression is CPU-bound and runs on
the calling thread. These calls hold the raw encoding and the container in
memory; the streaming calls below do not. A restore always requires the same
kernel build and devices.

### Streaming to storage

For durable storage, stream the snapshot instead of building it first:

```ts
const manifest = await machine.snapshotToChunks(
  {
    // Called in order, one chunk at a time. `bytes` is reused afterwards:
    // copy it if you keep it. IndexedDB put() clones it for you.
    write: (index, bytes) => storage.put(`new/${index}`, bytes),
    // Called once, last. Publish the manifest here and drop the old snapshot.
    commit: (manifest) => storage.publish(manifest, "new"),
    // Called instead when anything failed. Remove what was written.
    abort: () => storage.deleteAll("new"),
  },
  { stop: true, onProgress: ({ rawBytes, totalRawBytes }) => {} },
);

const resumed = await WebMachine.restoreFromChunks(
  manifest,
  (index) => storage.get(`new/${index}`),
  { persistence: true },
);
```

With `stop: true` the guest is held at the snapshot point until `commit()` has
completed. If the store fails, the call rejects and **the machine runs on**.

`restoreFromChunks()` checks each chunk's length and SHA-256 before using it and
the whole container's SHA-256 at the end. It creates the machine only after the
last check, so a missing, reordered, truncated or corrupt chunk rejects with its
index and never yields a machine.

Memory: neither call holds the raw encoding or the container; they add a window
of a few chunks. One copy of the guest's used memory is not avoidable with this
Unkernel version, on a save and on a restore. Both are freed when the call
settles. See ADR-0015 for measurements.

The container and manifest are the ones the buffered helpers use, so either side
can read the other's output:

```ts
import { joinSnapshotChunks, splitSnapshotChunks } from "@wirtualize/webmachine";

const { manifest, chunks } = await splitSnapshotChunks(stored, { chunkBytes: 4 * 1024 * 1024 });
const bytes = await joinSnapshotChunks(manifest, chunks);
```

`chunks` are views of one buffer. Store `chunk.slice()`: a structured clone of a
view (IndexedDB, `postMessage`) copies the whole buffer behind it.

Chunk `i` is a contiguous slice of the `KWZIP01` container. The manifest records
the container size, chunk size and count, a SHA-256 of the whole container and
one per chunk. The default chunk size is 4 MiB (4 KiB-64 MiB allowed).

With `persistence: true` and no `dataDisk`, Unkernel's own check rejects a
disk that changed after the snapshot; the SDK surfaces that error rather than
retrying with another disk. An in-session inline resume can reuse the object;
a reload resume (or a worker/SMP resume, where the worker reopens the store)
additionally needs the app not to boot the persistent disk first.
`machine.closeDataDisk()` closes the SDK-held store when the machine is
stopped. A worker restore cannot take an already-open `dataDisk` object (it
cannot cross to the worker); pass `persistence: true` so the worker reopens
the store instead.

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
