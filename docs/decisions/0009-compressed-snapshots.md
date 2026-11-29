# ADR-0009: Optional gzip snapshots with a self-describing container

- Status: accepted
- Date: 2026-11-29

## Context

`WebMachine.snapshotBytes()` encodes a `KernelSnapshot` with Unkernel's
`encodeSnapshot()`: `KWSNAP1\n`, a JSON header, console input, and every
non-zero 64 KiB guest page. Zero pages are already omitted, so a 128 MiB guest
with a small workload encodes to ~16 MB (base shell) or ~19 MB (Alpine 3.24),
and the demo stores that in IndexedDB for durable suspend. Most remaining bytes
are repetitive kernel/user pages that gzip compresses well, but changing the
raw encoding's semantics would break every stored snapshot and Unkernel's own
decoder. Streaming compression would also require an encoder-side container
the class does not need yet.

## Decision

1. Keep `snapshotBytes()` and its raw `KWSNAP1\n` encoding unchanged. Add
   instance `snapshotCompressedBytes(options?)` and static
   `restoreCompressedBytes(bytes, spec, options)`.
2. The compressed form is a container around the raw `encodeSnapshot()` bytes:

   ```
   offset  size  content
   0       8     magic "KWZIP01\n"
   8       1     container version (1)
   9       1     codec (1 = gzip)
   10      4     raw snapshot length, little-endian u32
   14      ..    gzip stream of the raw bytes
   ```

   The magic differs from the raw `KWSNAP` prefix at byte 2, so a prefix check
   cannot confuse them. The header length lets a truncated stream or a lying
   header fail with a specific error; the gzip trailer's CRC covers content
   corruption.
3. A codec is gzip via `CompressionStream("gzip")`/`DecompressionStream("gzip")`,
   present in browsers and Node 24. Shared code imports neither `node:zlib`
   nor a compression dependency. The decoder is strict about the container and
   refuses raw bytes with a message naming `restoreBytes()`; `restoreBytes()`
   detects the compressed magic and decompresses, so raw snapshots stored by
   older builds keep restoring through the same call.
4. The demo's durable suspend stores the compressed container in IndexedDB and
   keeps using `restoreBytes()` for both the in-session and reload resume.
   `persistence.snapshot`/disk identity/generation checks are unchanged, and
   the in-memory `snapshot()`/`restoreSnapshot()` contract is untouched.
5. `MachineCapabilities.snapshotCompression` reports whether the runtime has the
   stream classes. `compressedSnapshotInfo(bytes)` exposes the container's raw
   size for logging and for the demo's diagnostics.

## Evidence

Measured on this host (Node 24.22.2, 128 MiB guest, one warm guest file,
three runs; `packages/core/test/compression.test.ts` and
`pnpm bench:snapshot` / `pnpm bench:snapshot:alpine`, which check the round
trip, the restored file and a < 60% ratio):

| Guest | Raw encoded | Compressed | Ratio | gzip encode | decode | restore from compressed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Base shell | 16.06–16.19 MB | 2.95 MB | 18.3% | 278–302 ms | 107–278 ms | 175–189 ms |
| Alpine 3.24 | 18.94–19.01 MB | 3.94–3.95 MB | 20.7–20.8% | 284–326 ms | 99–136 ms | 174–211 ms |

One cold first call in a fresh process took 672 ms; the ranges above are warm
runs. A fresh process also measured raw encoding at 39–91 ms, restore at
~190–210 ms. The container round-trips to the exact raw bytes
(`Buffer.compare === 0`). Committed bench reports:
`bench/results/2026-11-29T10-21-09-169Z-snapshot-compression.json` (base shell)
and `bench/results/2026-11-29T10-21-11-892Z-snapshot-compression.json` (Alpine).

Playwright, Chromium 159, this host:

- Durable base-shell suspend (64 MiB guest): 15,337,340 raw bytes → 2,939,612
  stored bytes in 245 ms, stored magic `KWZIP01\n`; reload + *resume saved*
  restores the guest file.
- Persistent Alpine 128 MiB suspend: 3,975,917 stored bytes in 336 ms; the
  in-session resume and the after-reload resume both read the pre-snapshot
  files, and the disk identity/generation check still rejects a disk advanced
  after the snapshot (`boot.spec.ts` persistent-disk test unchanged).

The Node test asserts a stable bound of < 60% for the base-shell workload
(measured ~18%) and rejects truncated, short-header, flipped-byte and
wrong-version/codec containers.

## Consequences

Positive: durable snapshots shrink roughly 5× with no new dependency, no change
to the raw format, and a container that is distinguishable and validated before
use. Existing stored raw snapshots still restore.

Negative: compression blocks the calling thread, holds the raw encoding and the
compressed copy at the same time, and takes ~0.3 s for a 16–19 MB encoding on
this host. Decompression needs the complete container and allocates the full
raw snapshot, so it is not suitable for streaming a snapshot through storage.
Restore still needs the same kernel build and device configuration, and the
format does not deduplicate across snapshots. The u32 raw length caps a single
compressed snapshot at 4 GiB - 1 of raw encoding; the SDK rejects a larger one
rather than truncating. Worker/SMP and custom-kernel persistent disks still do
not support snapshots for the reasons in ADR-0003 (unchanged by compression).
