# ADR-0018: v64 SDK snapshots

- Status: accepted
- Date: 2026-12-31
- Related: ADR-0003 (persistent-disk snapshots), ADR-0007 (v64 IndexedDB
  disk), ADR-0009 (compressed snapshots), ADR-0015 (streaming snapshots)

## Context

ROADMAP Stage 1b listed snapshot/restore for the v64 SDK as open.
`packages/v64/src/machine.ts` reported `capabilities.snapshots: false`.

The pinned v64 core does expose the hooks needed:

- `V86.prototype.save_state()`/`restore_state()` (single-buffer V8 state:
  CPU, RAM, devices, VGA, UEFI variables and TPM store) and
  `save_state_stream()`/`restore_state_stream()` (V7 streaming) are in
  `v86.d.ts:1521-1554`, `src/main.js:351-421` and `src/browser/starter.js:2031-2081`.
  The single-buffer API refuses states over 2 GiB and extended RAM.
- A custom write-back disk implements `get/set/load` plus `flush, close, mark,
  generation, get_state, set_state, check_state` (`src/disk_options.js:20`).
  Its snapshot state is a reference array
  `["v86-writeback", 1, identityJson, generation, byteLength]`, never the
  image bytes; v64 validates it before restoring
  (`src/disk_writeback.js:135-190`, `src/cpu.js:1390-1445`).
- `state.js` serializes `get_state()` by iterating its numeric elements, so a
  plain object return value is serialized as `[]`.

Two SDK-side blockers had to be fixed for a real slice:

1. `IdbDisk.get_state()`/`OpfsDisk.get_state()` returned a plain object
   `{ kind, name, size, generation }`, not v64's array reference, and
   `check_state()` returned a boolean while v64 calls it for its throw-on-
   mismatch side effect.
2. Neither disk persisted its generation (or an identity) across a reload, so
   a snapshot taken after writes could not be checked against a fresh disk
   instance in a new page.

## Decision

1. **Snapshot object and byte container.**
   `V64Machine.snapshot()` returns a `V64Snapshot` containing the v64 state
   `ArrayBuffer`, the normalized machine config, artifact SHA-256 digests,
   resolved ISO provenance, the bounded serial replay/shell-ready flag, and the
   persistent disk write-back reference. `snapshotBytes()` wraps it in a
   `WMV64SNP` container: 8-byte magic, version byte, u32 header length, u32
   CRC-32 and the JSON header + state bytes. The CRC-32 covers the header and
   the state; `decodeV64Snapshot` verifies it before parsing or trusting any
   header field, and `validateV64Snapshot` rejects wrong magic, version,
   truncated headers, length mismatches and CRC failures. `sealV64Snapshot`
   computes the checksum for a freshly built snapshot.
   `specFromV64Snapshot` rebuilds a boot spec when the caller omits one.
2. **Snapshot pauses, flushes and resumes.** `snapshot()` refuses unless the
   machine is running and no `exec` is in flight, stops the emulator (which
   makes v64 flush writeback disks), calls `save_state()`, captures the disk
   reference, and resumes the emulator in `finally`. Our emulator-started/
   stopped listeners ignore the pause so timings/state stay consistent.
   Writes, execs and input are refused while the snapshot is in flight, and
   `stop()` sets `stopping` then waits for the snapshot's completion promise
   before stopping/destroying the emulator and disk, so a concurrent stop
   cannot race the snapshot's resume.
3. **Disk reference contract.** `IdbDisk` and `OpfsDisk` now return v64's
   `["v86-writeback", 1, identityJson, generation, byteLength]` array and
   implement throwing `check_state(state)` and reference-only `set_state`.
   Each image has a persisted identity UUID and monotonic generation:
   - IdbDisk stores a metadata record at chunk index `-1` in the existing
     `chunks` store (`kind: "v64-idb-disk-meta"`), so the database version and
     `{ index, data }` chunk format are unchanged and the host chunk tools
     ignore it. `load()` restores or creates it; `flushAll()` writes the new
     generation **before** the chunks, so a crash can only refuse an old
     snapshot, never accept changed data.
   - OpfsDisk keeps `meta.json` in its `v64-opfs:<name>` directory. The worker
     reads/creates it on `open` and returns it to the main thread. After a
     snapshot mark or restore, the main thread advances the generation once
     and sends it with the first `set`; the worker writes `meta.json` **before**
     writing any segment bytes (and rejects a backwards generation). A write
     that survives a crash without a later flush therefore already carries the
     newer generation, so an old snapshot is refused rather than accepted.
     `flush`/`close` also persist the generation before flushing segments.
     OpfsDisk refuses `get_state()`/`mark()` until the generation is persisted
     and segments are flushed (`persistedGeneration`/`flushedGeneration`).
   - Both backends refuse to open an existing disk whose stored metadata size
     differs from the requested size (or whose metadata record is malformed)
     instead of silently rotating its UUID and generation; reset requires
     deleting the disk explicitly.
4. **Restore into a fresh machine.** `V64Machine.restore(snapshot, spec?)`
   validates the snapshot, refuses unsupported configurations, builds a fresh
   `V64Machine` (using the spec or `specFromV64Snapshot`), and checks the
   normalized config before `start()`. `start()` then verifies artifact
   digests and resolved ISO provenance against the snapshot, loads the same
   disk backend/name/size, checks its identity/generation/byteLength against
   the snapshot reference, seeds the serial replay and shell-ready flag, calls
   `restore_state()` before `run()`, and enters `running` without waiting for
   a login prompt.
5. **Refusals and limits.** Snapshots are refused for:
   - `network: "wisp"` (v64 captures e1000 registers but not the host Wisp
     connection);
   - `mediaDisks` (v64 copies every read-only `SyncBuffer` into the state);
   - `memoryMiB > 2048` (single-buffer `save_state` cannot include extended
     RAM; streaming is not wired yet);
   - a state that exceeds v64's 2 GiB single-buffer limit (surfaced as
     `V64UnsupportedError`);
   - restoring with a different config (including display and login fields),
     ISO provenance or artifact digest, or a persistent disk whose identity or
     safe-integer generation moved on.
   A memory disk and an `iso.verify: true` CD are `SyncBuffer`s, so their
   bytes are part of the state; persistent disks are references only. There
   is no compression, chunked storage or streaming. Host tools that write
   IdbDisk chunks directly bypass the metadata generation. A streamed ISO is
   checked only by URL, size and recorded SHA-256 (its bytes are not hashed
   unless `iso.verify: true`). The browser gate was not extended in this
   change (parent serializes browser gates), so the evidence is Node unit
   tests only.

## Evidence

Commands run in the lane worktree with `TMPDIR=/home/agent/.t3/tmp/wm-test-tmp`:

- `pnpm build` — pass (all workspace packages + Vite app build).
- `pnpm typecheck` — pass (core, v64, cli, runtime, web).
- `pnpm test` — all workspace packages pass: core 61/61, v64 73/77 (4
  v64-patch tests skip without a v64 checkout), runtime 2/2, web 73/73, cli
  47/47; 260 tests, 256 pass, 4 skip, 0 fail.
- `pnpm check:syntax` — 77 scripts parse.

Tests added/updated:

- `packages/v64/test/snapshot.test.ts`: CRC vector, encode/decode round trip,
  truncated/bad-magic/wrong-version/CRC/header errors, metadata/disk-reference
  validation, config/artifact/ISO/disk mismatch messages, `specFromV64Snapshot`,
  and `V64Machine.restore` refusing malformed/mismatched/unsupported snapshots
  before boot (valid snapshot reaches the explicit browser-only error).
- `packages/v64/test/idb-disk.test.ts`: v64 reference shape, `check_state`/
  `set_state` mismatch errors, and identity/generation persistence across
  reloads with post-snapshot writes refused before and after reload.
- `packages/v64/test/opfs-disk.test.ts`: drives the real built
  `dist/opfs-worker.js` over a fake OPFS directory, pinning `meta.json`
  creation/update and reload generation checks.

Code read against the pinned v64 source (`bc033e2`) in the cached checkout;
browser integration (`pnpm test:v64-sdk`/`test:v64-demo`) was intentionally
not run by this lane.

## Consequences

Positive: real v64 state snapshots and restore with honest disk identity/
generation checks that survive reloads; persistent disk bytes are not copied
into the snapshot; a wrong build, ISO or disk state is refused before the guest
runs.

Negative: single-buffer snapshots are large (full used RAM + any SyncBuffer
disks/CDs), block briefly while stopping/saving and CRC-checking, and have no
compression/chunking/streaming. Wisp, media disks and >2 GiB RAM machines
cannot be snapshotted. The canvas may not repaint until the guest's next
display update after restore. Host-side chunk tools bypass the IdbDisk
metadata generation. The browser gate for v64 snapshot/restore remains to be
added.
