# ADR-0012: An OPFS block backend for the v64 disk

- Status: accepted (experimental, Chromium-verified)
- Date: 2026-12-02
- Related: ADR-0007 (v64 persistent disk), ADR-0010 (shared-folder storage)

## Context

The installed Windows 10 LTSC disk writes during profile creation exposed the
cost of the IndexedDB write path. Measured on this host (Chromium, 256 MiB
sparse disk):

| Path | Random 4 KiB write (p50) | Sequential stream |
| --- | --- | --- |
| IndexedDB, 1 MiB read-modify-write (old) | 2.2 ms | 11.7 MB/s |
| IndexedDB, 1 MiB record + dirty cache (ADR-0007 revision) | — | 311 MB/s |
| OPFS `FileSystemSyncAccessHandle` in a worker | **10 µs** | 223–274 MB/s incl. flush |

The cache removed the read-modify-write and the clone/commit per guest write,
but every commit still runs a structured clone and an IndexedDB transaction on
the renderer thread that executes guest code. OPFS's fast primitive is ~220–380×
faster per random write and moves that work to a worker.

The catch: `createSyncAccessHandle()` is worker-only (undefined on the main
thread, and `Atomics.wait` throws there), while v64 runs the emulator on the
page's main thread. The disk contract v64 consumes is already callback-based
(`get`/`set`/`load`/`flush`/`close`), so a worker-owned adapter fits without
patching v64. A 12 GiB sparse file is also possible (`truncate` allocates
nothing), but `storage.estimate()` counts the logical size against quota, so the
file must be composed of lazily created segments to keep quota proportional to
the touched data.

## Decision

Add `OpfsDisk` (`packages/v64/src/opfs-disk.ts`) with a dedicated worker
(`packages/v64/src/opfs-worker.ts`) and expose it as
`V64BootSpec.disk.backend: "opfs"` (also `?backend=opfs` on `/windows.html`).

- One directory per disk, `v64-opfs:<name>`, holding lazily created **16 MiB
  segment files**; reads of missing segments are zeroes (sparse).
- The worker owns at most 16 `FileSystemSyncAccessHandle`s (LRU) and serves
  `open`/`get`/`set`/`flush`/`close` over `postMessage`; `get` transfers its
  result buffer.
- `flush()` (the guest's ATA FLUSH CACHE), `close()`/`destroy()` and a 1 s timer
  push dirty segments to disk; the main-thread adapter gates requests behind
  `load()` so an early v64 access cannot race the worker.
- The 4 KiB write copies the caller's buffer into the message (v86 reuses its
  own buffer, and a typed-array view is not transferable); the copy is well
  under the 10 µs handle write.
- IndexedDB stays the default and the fallback; nothing migrates automatically.

## Consequences

- Random metadata writes get the 220–380× improvement, and the clone/commit
  cost leaves the thread that runs guest code.
- A disk has exactly one writer: OPFS fails loudly with
  `NoModificationAllowedError` instead of two tabs silently diverging (the
  IndexedDB backend has no such lock).
- Quota is counted at the logical size, so free space must cover the image size
  even though segment files only allocate what was touched; a 12 GiB disk needs
  a migration copy (the existing 6.3 GB profile at the repo's measured ~38 MB/s
  is a ~3 min one-time copy) plus headroom.
- No host-side `dump-idb-chunks.mjs`/`patch-idb-chunks.mjs` equivalent for OPFS
  yet, and no automatic IdbDisk → OPFS migration; both are follow-ups.
- Verified in Chromium only: `tests/browser/opfs-disk.spec.ts` writes across two
  segments, reads back byte-identically, flushes, closes, reopens and checks
  that only the two touched segment files exist. Firefox/WebKit OPFS sync-handle
  behaviour is not measured here.
- A full Windows boot on OPFS has not been measured yet; that is the settling
  experiment (copy the installed image, boot `?backend=opfs`, compare
  run()→lock-screen time and a fixed in-guest write).
