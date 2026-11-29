# ADR-0010: Durable shared-folder trees, OPFS first with IndexedDB fallback

- Status: accepted
- Date: 2026-11-29

## Context

The demo's `/mnt/work` 9p mount was backed by an in-memory `MemoryFs` and
persisted only root-level files as bare keys in the `webmachine-workspace`
IndexedDB store. Directories existed in the guest's view but disappeared on
reload, and uploading a directory flattened it. Worker/SMP machines already
boot without a `mounts` entry because the Fs handlers live on the page thread
and the SDK does not transfer an Fs into a worker.

The browser now exposes the origin private file system (`navigator.storage.
getDirectory()`) in every engine the demo tests, but it is not universal and
can be unavailable (or unwritable) in private/restricted contexts. Whatever
the demo promises has to survive a reload, report what it is actually using,
and never silently lose a file when a write fails.

## Decision

1. Add `apps/web/src/shared-folder.ts` with a tiny absolute-path backend
   interface (`list`, `read`, `write`, `mkdir`, `remove`) and three
   implementations:
   - `OpfsBackend`: real OPFS directories and files, opened only after a
     write/read/remove probe proves the root is writable.
   - `IdbBackend`: the existing `webmachine-workspace`/`files` store, using
     `f/<path>` and `d/<path>` records for files and directories. Bare keys
     from the old root-only store are migrated in one transaction on open and
     remain readable if that transaction cannot commit.
   - `MemoryBackend`: explicit degradation (and the backend used by the Node
     unit tests).
2. Selection order is OPFS, then IndexedDB, then memory. `?shared=opfs|
   indexeddb|memory` overrides the order for tests/debugging. The panel header
   badge and the status bar name the active backend; every fallback and
   migration adds a toast/`notice`, including "memory (not durable)".
3. Path validation lives in the module, not the panel. `normalizeSharedPath`
   rejects absolute paths, backslashes, empty segments and `.`/`..` and
   normalises to `/a/b`; `canonicalSharedPath` validates the backend form.
   `SharedFolder` exposes relative-to-root paths to the UI (root `/` allowed)
   and keeps the canonical form private, so `write("../x")` and
   `write("/x")` fail in the API as well as in the UI.
4. The `MemoryFs` stays the 9p source of truth. `SharedFolder` restores the
   stored tree into it at startup and subscribes to `MemoryFs.onChange`, so a
   guest `mkdir`, write, rename or remove is mirrored to the backend in a
   serialised queue. Host uploads update the `MemoryFs` immediately and then
   persist; a storage failure returns `persisted: false` and toasts instead of
   crashing.
5. OPFS migration: before the first boot, root files still in the old
   IndexedDB store are copied into OPFS (skipping names already present with
   the same bytes). Old records are deleted only after the copy succeeds; a
   name that exists in OPFS with different bytes is left in IndexedDB and
   reported. IndexedDB-only users are migrated to `f/`/`d/` records in place.
6. The UI can open directories, go up with a breadcrumb, upload files and
   directories (`webkitdirectory` and drag/drop via `webkitGetAsEntry`, empty
   dropped directories included), download a file, and create a directory.
   Sizes and an explicit empty state are shown.
7. Worker/SMP mounts stay out of scope: Unkernel mounts an `Fs` in the
   process where the 9p server runs, and the SDK has no transfer/proxy for a
   host `Fs` into a worker. The demo hides the panel there rather than
   pretending the folder exists.

## Consequences

- Reloads restore the whole tree, not just root files. The same code path
  works with OPFS and IndexedDB; a browser with neither keeps a working but
  explicitly non-durable in-memory folder.
- OPFS writes are per-file (`createWritable`), so a large guest write is
  mirrored as whole-file snapshots rather than blocks. This is acceptable for
  the demo's files and is serialised; it is not a general-purpose filesystem
  cache.
- There is no cross-tab lock for the shared folder (the data disk has one).
  Two tabs writing the same path race; this is documented, not hidden.
- OPFS data is still origin storage: it can be evicted under quota pressure,
  and the demo does not request persistent storage. IndexedDB is subject to
  the same browser policy.
- Symlinks created in the guest are visible over 9p but are not persisted;
  the UI reports that instead of dropping them silently.
- A browser without OPFS still gets durable trees through IndexedDB, and old
  root-only records survive the change.
