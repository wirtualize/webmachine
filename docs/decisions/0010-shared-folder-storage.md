# ADR-0010: Durable shared-folder trees, OPFS first with IndexedDB fallback

- Status: accepted
- Date: 2026-11-29
- Updated: 2026-11-29 (cross-tab Web Locks coordination, ADR-0010 §8)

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
8. Two tabs of one origin share the same durable folder and coordinate:
   - **Mutations are serialised with Web Locks.** `SharedFolderSync`
     (`apps/web/src/shared-folder-sync.ts`) wraps every mutating operation in
     `navigator.locks.request("webmachine-shared-folder")`. That covers host
     `write`/`mkdir`/`remove`, the guest→storage mirror tasks and the reload
     that precedes a host mutation. An in-page FIFO queue keeps one page's
     operations in call order. Reads (`list`, `read`) stay lock-free; the
     initial restore is a lock-free snapshot and the BroadcastChannel change
     notice triggers a coalesced reload afterwards.
   - **Reload before apply.** A host mutation acquires the lock, re-lists and
     reads the stored tree, merges it into the 9p `MemoryFs`, then applies the
     change and persists. A tab that has not seen another tab's file therefore
     does not shadow it. Entries removed from storage are pruned from the local
     tree, except guest symlinks, paths with an in-flight guest mirror and
     paths whose last persist failed. Guest mirror tasks deliberately do *not*
     reload first: `MemoryFs` already holds the guest's new bytes and reloading
     would undo the write.
   - **Presence is informational.** A BroadcastChannel
     (`webmachine-shared-folder`) sends `hello`/`beat`/`bye` presence and
     `busy`/`idle`/`changed` beacons. `SharedFolderStatus` exposes
     `coordination`, `presence`, `tabs`, `otherTabs`, `peerBusy`, `revision`,
     `remoteWrites` and `lastRemoteWrite`; the panel and status bar show a
     concise "another tab …" notice. Presence never blocks a second tab from
     booting, and a peer that stops beating expires after the TTL.
   - **Fallback.** Without Web Locks the folder still works and reports
     `coordination: "none"` with a one-time warning. Without BroadcastChannel
     it reports `presence: "none"` and cannot see other tabs. `?shared-sync=none`
     exercises the no-lock path in tests.

## Consequences

- Reloads restore the whole tree, not just root files. The same code path
  works with OPFS and IndexedDB; a browser with neither keeps a working but
  explicitly non-durable in-memory folder.
- OPFS writes are per-file (`createWritable`), so a large guest write is
  mirrored as whole-file snapshots rather than blocks. This is acceptable for
  the demo's files and is serialised; it is not a general-purpose filesystem
  cache.
- Conflict rule: every persisted file is a whole-file write, so concurrent
  writes to the *same path* are serialised last-writer-wins — there is no byte
  or line merge. Within one lock-held host mutation there is no lost update:
  the tree is reloaded after taking the lock, and a file another tab created is
  kept. A guest rename of a directory rewrites that whole moved subtree, so the
  subtree (not the individual file) is the last-writer-wins unit for renames.
  A visible "another tab changed the shared folder" toast plus
  `remoteWrites`/`lastRemoteWrite` records the overwrite instead of hiding it.
- A mutation waits at most 15 s for another tab's lock and then fails with
  `another tab kept the folder lock for 15s; nothing was written` (the
  guest-visible tree is untouched too). Web Locks are released when a tab
  closes or crashes; presence expires via the heartbeat TTL, so a dead tab
  cannot hold the folder forever.
- Remaining cross-tab limits: presence and change notices are best-effort and
  can be missing (no BroadcastChannel, dropped message, tab suspended); the
  next host mutation's reload still reconciles storage, but the local 9p view
  can lag until then. There is no revision counter in storage, no merge and no
  cross-origin sharing. Coordination is per origin and per folder name; a
  different origin (or a private window) has its own storage.
- OPFS data is still origin storage: it can be evicted under quota pressure,
  and the demo does not request persistent storage. IndexedDB is subject to
  the same browser policy.
- Symlinks created in the guest are visible over 9p but are not persisted;
  the UI reports that instead of dropping them silently.
- A browser without OPFS still gets durable trees through IndexedDB, and old
  root-only records survive the change.
