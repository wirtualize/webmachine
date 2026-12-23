# ADR-0015: Streaming snapshots

- Status: accepted
- Date: 2026-12-23
- Extends: ADR-0009 (container and chunk formats, both unchanged), ADR-0003

## Context

A durable suspend built the raw encoding of guest memory, then the gzip
container, then stored it in 4 MiB IndexedDB records. A resume joined the whole
container and decompressed it whole. Peak memory therefore held raw and
compressed copies on top of the guest.

Three more problems turned up while measuring:

- The demo stored each chunk as a `subarray()` of the container. A structured
  clone of a view serializes its entire buffer, so **every record contained the
  whole container** and a save wrote chunks x container bytes. ADR-0009's claim
  that chunk records are bounded was wrong.
- The machine was stopped before anything was stored, and chunks overwrote the
  previous snapshot in place. A crash or a full disk lost both.
- Unkernel's `Kernel` keeps its options for life, including `restore`. A resumed
  machine therefore pinned a complete image of its own memory.

## What Unkernel 0.2.0-261127 allows

From `node_modules/unkernel/dist/_chunks/core.mjs`, not its documentation:

| Step | Behaviour | Consequence |
| --- | --- | --- |
| `snapshotPoint()` | calls `copySnapshotMemory()` before any callback runs | one image of the guest's used pages exists before a caller sees a snapshot |
| `snapshot({ commit })` | holds the kernel until `commit(snapshot)` settles; on rejection the kernel runs on | storage can finish before the machine is given up |
| `KernelSnapshot` | a plain object with `memory: Uint8Array` | pages can be read incrementally, and an image can be built by someone else |
| `encodeSnapshot()` / `decodeSnapshot()` | whole buffers only | not usable for the pages; still used here for the header |
| `restore` | needs a complete `memory`; `boot()` copies it into a new `WebAssembly.Memory` | one image must exist before a resume; no stream or prefilled memory is accepted |

So everything after the image can stream on a save, and everything before it on
a restore. The image itself cannot be removed from outside.

## Decision

1. **SDK.** `machine.snapshotToChunks(sink, options)` and
   `WebMachine.restoreFromChunks(manifest, read, spec, options)`, over
   `writeSnapshotChunks()` / `readSnapshotChunks()`. Existing functions are
   unchanged.
2. **Same bytes.** The raw encoding equals `encodeSnapshot()` byte for byte (a
   test compares them, so an upstream format change fails loudly), wrapped in the
   same `KWZIP01` container and described by the same `wmsnap-chunks/1`
   manifest. The non-zero pages are counted first, which makes the raw length in
   the container header known before compression starts. Old and new code read
   each other's snapshots, except that an older demo refuses one stored in the
   second slot (its chunks appear missing).
3. **Backpressure and explicit frees.** One 64 KiB page is written at a time and
   the next chunk is not produced until the sink has taken the last. Consumed
   stream output is detached with `ArrayBuffer.prototype.transfer(0)`; otherwise
   hundreds of megabytes of garbage are resident before a collection. The image
   is released the same way, and after any restore the SDK clears the copy of the
   options the kernel keeps.
4. **Hashing.** Per-chunk SHA-256 stays in WebCrypto. The whole-container SHA-256
   needs an incremental hash, which WebCrypto lacks.
   - A root over the chunk hashes would be as strong and free, but it is not the
     `sha256` that `wmsnap-chunks/1` promises, so it would need a second format.
   - Plain JavaScript ran at 18-50 MB/s in Chromium, too slow.
   - `sha256.ts` assembles a small WebAssembly compression function from readable
     code: 59-123 MB/s next to WebCrypto's 104-172 in the same run on a loaded
     host. No dependency, no binary blob.
5. **Nothing runs unverified.** Restoring as a stream consumes bytes before the
   last check. Each chunk's length and hash are checked before a byte of it is
   decompressed. The raw parser then checks sizes, page order and page bounds,
   and the gzip checksum and whole-container hash follow at the end.
   `createKernel()` is called only after all of that, so a bad chunk rejects with
   its index and never yields a machine.
6. **A stopping save commits first.** With `stop: true` the guest is held until
   `sink.commit()` has completed. A failure, a timeout (10 minutes by default) or
   an aborted signal runs `sink.abort()`, and the guest runs on.
7. **Crash-safe store** (`apps/web/src/snapshot-store.ts`). Two chunk slots:
   `latest` names the one in use, a save fills the other, and one transaction
   writes `latest` and deletes the old slot. Orphans of an interrupted save are
   removed at the next page load or save. Web Locks keep tabs from sweeping,
   replacing or deleting what another tab is saving, reading or suspended on.
8. **IndexedDB reads.** Every value read leaves a second copy in the browser's
   request objects until a garbage collection: a restore grew by the size of the
   container. Storing Blobs fixed that but moved the growth to the browser
   process during a save. Containers over 16 MiB are therefore read in 8 MiB runs,
   each by a worker that is then terminated.
9. **Demo.** Suspend and resume use this path and report progress in the existing
   boot strip. An in-session resume reads the store instead of keeping the
   container in memory. If the store fails, the machine is still running and is
   suspended in memory as before.

Disk identity and generation checks are untouched: the disks are sealed and
durable before the commit runs, and Unkernel's `snapshotDiskMismatch()` still
decides.

## Evidence

`pnpm bench:snapshot:stream`, Chromium 159.0.8154.6, Intel(R) Core(TM) i5-8365U CPU @ 1.60GHz, one run per cell on
a host shared with other jobs (load average 15 on 8 threads), so times are rough and small
differences mean nothing. `dirty` guests hold a quarter of their memory in random
data. Renderer RSS above its value just before the operation, MB = 10^6 bytes:

| Guest | Raw / container | Save peak: image, buffered, streamed | Over the image: buffered, **streamed** | Save time: buffered, streamed | Restore peak: buffered, streamed | Over the floor: buffered, **streamed** | Restore time: buffered, streamed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 64 MiB idle | 15 / 2.9 MB | 18, 55, 39 MB | 36, **20** MB | 0.8, 0.9 s | 110, 101 MB | 25, **16** MB | 0.7, 0.6 s |
| 128 MiB idle | 16 / 3.0 MB | 19, 56, 40 MB | 37, **21** MB | 1.0, 1.0 s | 113, 101 MB | 29, **17** MB | 0.6, 0.6 s |
| 256 MiB idle | 18 / 3.1 MB | 21, 61, 42 MB | 40, **20** MB | 1.0, 1.1 s | 118, 102 MB | 29, **13** MB | 0.7, 0.8 s |
| 512 MiB idle | 22 / 3.5 MB | 25, 70, 49 MB | 45, **24** MB | 1.0, 1.0 s | 134, 100 MB | 41, **7** MB | 0.3, 0.7 s |
| 64 MiB dirty | 32 / 19.7 MB | 35, 146, 58 MB | 112, **23** MB | 2.4, 2.1 s | 144, 118 MB | 41, **15** MB | 0.8, 1.1 s |
| 128 MiB dirty | 50 / 36.6 MB | 53, 248, 75 MB | 195, **22** MB | 4.1, 4.5 s | 246, 156 MB | 111, **21** MB | 1.4, 2.2 s |
| 256 MiB dirty | 86 / 70.4 MB | 89, 402, 112 MB | 312, **23** MB | 6.3, 6.6 s | 407, 231 MB | 197, **22** MB | 2.4, 2.9 s |
| 512 MiB dirty | 157 / 137.9 MB | 160, 769, 196 MB | 609, **36** MB | 13.9, 14.9 s | 788, 373 MB | 439, **24** MB | 3.9, 4.6 s |

*Image* is `machine.snapshot()` alone, the copy Unkernel always makes. The
restore *floor* is a restore from an image already in memory plus the size of one
image (the raw bytes); it is derived, not measured in one piece. *Buffered* is the
old path with its chunks copied before storing. As the demo really stored them,
the 64 MiB dirty guest wrote 98.6 MB for a 19.7 MB container and peaked at
171 MB on the save and 335 MB on the restore.

After a resume and a garbage collection, the page's own heap and buffers held
22.5 MB at every guest size. With the image pinned, as before, a 512 MiB guest held
559.3 MB (address space: untouched zero pages count, so less of it is resident).

Memory is process RSS sampled every few milliseconds. It can miss shorter
peaks, and it includes freed memory the allocator has kept and garbage not yet
collected: it is what the system had to provide, not what was reachable.

Reports: `bench/results/2026-12-23T23-39-00-664Z-snapshot-streaming.json` and
`bench/results/2026-12-23T23-44-24-816Z-snapshot-streaming.json` (views).

Tests: `packages/core/test/snapshot-stream.test.ts`, `sha256.test.ts` and
`tests/browser/snapshot-streaming.spec.ts` cover corrupt, missing, swapped and
truncated chunks, a tab closed mid-save, a store that fails mid-save, two tabs,
old layouts, a disk written after the snapshot, and a guest whose files and
running process survive a page reload.

## What is bounded and what is not

Bounded, whatever the guest's size: everything the SDK and the store add to the
image, in both directions.

Not bounded:

- **One image of the guest's used pages**, on a save and on a restore.
- In worker mode, that image stays with the worker's kernel after a restore. The
  SDK can clear it only inline.
- The in-memory fallback, when the store fails, holds the compressed container.
- A legacy record that is one whole container is still restored whole. The next
  save replaces it.

Two upstream changes would remove the image:

1. `snapshot({ commit })` lending a view of the held kernel's live memory and its
   free-page map instead of a copy. The kernel is parked during a commit already,
   so the view would be stable.
2. `restore` accepting a loader, called with the new `WebAssembly.Memory` before
   `kw_resume`, that rejects to cancel the boot. The checks above could then run
   while the guest's own memory is filled.

Dropping `opts.restore` after the load would fix worker mode.

## Consequences

Positive: the SDK's share of peak memory no longer grows with the guest; a failed
or interrupted suspend loses neither the machine nor the previous snapshot; a
save writes each byte once; every resumed inline machine drops a copy of its own
memory, on the old restore calls too.

Negative:

- Old and new snapshot both occupy storage until the commit, so a suspend needs
  room for two.
- The guest is held, not stopped, while it is stored, and the page thread shares
  its time with the compression.
- While one tab is suspended, another tab's suspend stays in memory only.
- `start()` on a machine that was resumed and then stopped now fails with a
  message. It used to replay the pinned snapshot; nothing in this repository
  did that.
- The container's u32 raw length still caps a snapshot at 4 GiB - 1.
- The publishing transaction asks for `strict` durability, chunk writes use the
  browser's default. A closed or crashed tab is covered and tested. Power loss is
  not tested; a chunk lost that way would be refused by its hash.
