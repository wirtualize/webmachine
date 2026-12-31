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

## Chunked durable storage (2026-11-29)

The container format above is unchanged. What changed is how the demo stores
it: one whole-container IndexedDB record became a manifest plus bounded
records, so a write does not have to allocate a single multi-megabyte value
and a read can fetch pieces independently.

1. `splitSnapshotChunks(container, { chunkBytes })` accepts only a complete
   `KWZIP01` container (`KWSNAP` raw bytes are refused with a message telling
   the caller to compress first), validates its header, and returns chunk
   views plus a JSON manifest:

   ```json
   {
     "format": "wmsnap-chunks/1",
     "containerBytes": 10200526,
     "chunkBytes": 4194304,
     "chunks": 3,
     "sha256": "<hex SHA-256 of the whole container>",
     "chunkSha256": ["<hex>", "<hex>", "<hex>"],
     "rawBytes": 25495836,
     "createdAt": "2026-11-29T12:31:38.341Z"
   }
   ```

   Chunk `i` is the container slice `[i * chunkBytes, min((i + 1) *
   chunkBytes, containerBytes))`, so all chunks but the last are exactly
   `chunkBytes` long. `chunkBytes` defaults to 4 MiB and is bounded to
   4 KiB–64 MiB; the manifest is bounded to 1 048 576 chunks and a container
   to 4 GiB - 1. `createdAt` is caller-supplied (the split has no clock) and
   `rawBytes` comes from the container header.
2. `joinSnapshotChunks(manifest, chunks)` validates the manifest shape and
   limits first, then requires a complete set of `{ index, bytes }` entries
   in index order. Missing, duplicated, reordered, extra, mis-sized and
   hash-mismatched chunks are rejected with an error naming the index; the
   whole-container SHA-256 is checked after the pieces are joined, and the
   joined header's raw length must match `rawBytes` when present. A missing
   chunk therefore invalidates the snapshot; it is never resumed partially.
3. The demo keeps the existing IndexedDB database `webmachine-snapshots` and
   store `snapshots`. `latest` holds the chunk manifest itself, with the demo's
   metadata fields (`memoryMiB`, `distroUrl`, persistence and disk identity)
   alongside its format fields, and chunk `i` lives at `latest:chunk:<i>`. A
   metadata record with a nested `manifest` field is also recognised. Each
   chunk and the manifest are written in their own
   readwrite transaction, chunks before the manifest, then superseded chunk
   keys are deleted in one transaction. The save reads the manifest and key
   set back and only then reports the snapshot as reload-safe. The keys are
   deterministic, so an overwrite is not atomic across the whole chunk set:
   if a chunk or manifest write fails, the demo deletes `latest` and every
   chunk rather than leave a mixed snapshot behind.
4. Restore reads every chunk in one readonly transaction and joins them; the
   hook reports the read and join times. A legacy single-record `{ bytes }`
   value (compressed or raw) is read unchanged, and the next save replaces it
   with the chunked form. Deleting a saved snapshot removes `latest` and the
   whole `latest:chunk:*` range.
   *Superseded by ADR-0015*: the demo stored views of the container, and a
   structured clone of a view carries its whole buffer, so the records written
   here were not bounded. The overwrite in place is gone too.
5. This is storage chunking, not a new encoder or a streaming encoder.
   Unkernel still produces one encoded buffer, ADR-0009 still compresses it
   into one container, and `joinSnapshotChunks` needs the complete container
   and the full raw allocation before Unkernel can decode. Peak memory is not
   reduced.

### Chunked storage evidence

Node 24.22.2 on this host, real 128 MiB Alpine 3.24 guest, one write to
`/tmp`, `pnpm bench:chunks` (the script checks the byte-identical join):

| Guest state | Raw | Container | Ratio | Chunks @ 4 MiB | Chunks @ 1 MiB | Split @ 4 MiB | Join @ 4 MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Idle Alpine, 3 warm runs | 18.94–19.07 MB | 3.95–3.97 MB | 20.8–21.0% | **1** | 4 | 13.3–16.9 ms | 6.9–8.0 ms |
| + 6 MiB incompressible `/tmp` file, 1 run | 25.50 MB | 10.20 MB | 40.0% | **3** | 10 | 21.4 ms | 21.0 ms |

The idle Alpine container is smaller than 4 MiB, so the default chunk size
yields one chunk; a guest with more incompressible pages (or a lower
`?chunkKiB=`) produces several. Chunk counts and sizes are derived, not
configured: `chunks = ceil(containerBytes / chunkBytes)`.

Chromium 159, this host, Playwright (`tests/browser/boot.spec.ts`; one run each,
shared-host timings):

| Case | Container | Chunks | Split | Write (incl. verify) | Read | Join | Transactions |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 128 MiB Alpine + 6 MiB fill, default 4 MiB | 10 350 404 / 10 192 666 B | 3 | 22.2 ms | 113.8 ms | 57.7 ms | 24.9 ms | 7 save / 1 read |
| 64 MiB base shell, `?chunkKiB=256` | 2 933 858 B | 12 | 6.1 ms | 132.3 ms | 87.4 ms | 9.0 ms | 16 save / 1 read |

Both reload resumes read the pre-snapshot guest files; the Alpine case also
verified the 6 MiB fill file after the reload. Deleting `latest:chunk:2` and
reloading produced `snapshot: chunk 2 is missing from IndexedDB (key
"latest:chunk:2")` instead of a resume. The legacy record test seeded the old
`{ bytes }` shape and resumed it unchanged. Committed reports:
`bench/results/2026-11-29T12-33-36-052Z-snapshot-chunks.json` (idle) and
`bench/results/2026-11-29T12-31-38-341Z-snapshot-chunks.json` (6 MiB fill).
The save transaction count is one initial key read, one per chunk, one
manifest write, one stale-key delete when needed, and two verification reads;
the read path is one transaction for all chunks plus the join.

## Consequences

Positive: durable snapshots shrink roughly 5× with no new dependency, no change
to the raw format, and a container that is distinguishable and validated before
use. Existing stored raw snapshots still restore. Chunk records are bounded by
`chunkBytes` (4 MiB default), so no stored value grows with guest memory; a
read fetches pieces independently and the manifest names a damaged or missing
piece by index. Legacy whole-container records remain readable.

Negative: compression blocks the calling thread, holds the raw encoding and the
compressed copy at the same time, and takes ~0.3 s for a 16–19 MB encoding on
this host. Chunking adds a second hash pass over the container and, in the
demo, an extra IndexedDB transaction per chunk; it does not lower encoder or
decoder peak memory, and restore still needs the complete joined container.
Decompression needs the complete container and allocates the full raw snapshot,
so it is not suitable for streaming a snapshot through storage. A missing or
corrupt chunk invalidates the whole snapshot. Restore still needs the same
kernel build and device configuration, and the format does not deduplicate
across snapshots. The u32 raw length caps a single compressed snapshot at
4 GiB - 1 of raw encoding; the SDK rejects a larger one rather than truncating.
Worker/SMP and inline custom-kernel persistent disks were unsupported when
this ADR was written; since 2026-12-31 they use the same container and chunk
formats (ADR-0003 addendum, ADR-0015).
