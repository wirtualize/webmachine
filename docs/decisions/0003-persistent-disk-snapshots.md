# ADR-0003: Persistent-disk snapshots keep the CowDisk in the SDK

- Status: accepted
- Date: 2026-11-28

## Context

Unkernel snapshots record each disk's identity and write generation, and a
restore refuses a disk that changed since the snapshot. With the persistent
data disk built by Unkernel from `{ kind: "data", template: "bundled" }`, the
SDK never saw the `CowDisk`; `WebMachine.restore()` therefore rejected
`persistence` rather than claim an identity it could not check. The demo hid
suspend for persistent machines.

Unkernel's browser entry exposes `openDataDisk()`, `bundledBoot()` and
`loadKernelModule()`. A disk opened there can be passed to `createKernel()` as
a `BlockDevice` in `disks`, alongside the compiled module (so the kernel is not
fetched or compiled twice). `snapshot()` calls `snapshotSeal()` on every disk,
waits for the store commit, and records the generation it sealed. Reopening the
same IndexedDB store adopts the saved generation.

## Decision

1. In inline browser mode with the bundled kernel, the SDK loads the module
   once, reads the `unkernel.datadisk` custom section, opens the data disk with
   `openDataDisk()`, and passes the module and `CowDisk` to `createKernel()`.
   `PersistenceStatus` reports the disk's real `persistent` value and `notice`;
   a new `snapshot` flag says whether the SDK holds the disk.
2. Worker mode and custom kernels keep the spec path and report
   `snapshot: false`; their persistent-disk snapshots stay unsupported.
3. `MachineSpec.dataDisk` accepts an already-open `CowDisk` for restore, and
   `WebMachine.dataDisk` exposes the SDK-held disk. An in-session resume passes
   the exact object the snapshot sealed. A reload reopen goes through the same
   IndexedDB identity and generation; Unkernel's `snapshotDiskMismatch()` is the
   only acceptance check and its error is surfaced unchanged.
4. The demo may resume a persistent snapshot after a reload only by deferring
   the automatic boot until the user chooses resume or start fresh. Booting the
   disk advances its generation and correctly invalidates the snapshot.

No identity check is bypassed, no in-memory disk is presented as persistent,
and no new dependency is added.

## Evidence

Playwright (`tests/browser/boot.spec.ts`):

- SDK: 128 MiB Alpine guest with the persistent disk; encoded snapshot
  19.5–19.8 MB in 22–83 ms across runs; in-session restore with the retained
  `CowDisk` reads a file created before the snapshot. After a post-snapshot guest write + `sync`,
  reopening the store is refused with
  `snapshot: disk wdb (kwdisk:kwdata-v1) was written after the snapshot
  (generation 2, the snapshot has 1)`.
- Demo: `?persist=1`, write a file in the Alpine home and `/tmp`, `sync`,
  suspend (19.8–20.1 MB in 27–184 ms across runs), resume in session (both files),
  suspend again, reload, click *resume saved* before any boot, and read both
  files again.

## Consequences

Positive: real persistent-disk suspend/resume in session and after reload,
with Unkernel's consistency check intact; the kernel is compiled once.

Negative: an in-session resume needs the `CowDisk` object; a reload restore
needs no writes between snapshot and resume, because any boot or other writer
advances the store generation. Worker/SMP and custom-kernel machines keep the
spec path and do not support snapshots with persistence. Snapshots still carry
full guest memory; compressed storage is ADR-0009, streaming is separate work.

## Worker/SMP and custom-kernel disks (2026-12-31)

Decision 2 above is superseded for these two cases:

- **Worker/SMP machines** build the data disk from `{ kind: "data", template:
  "bundled" }` inside the worker. In a browser the worker has IndexedDB and
  `openDataDisk()` opens the same `kwdisk:kwdata-v1` store as inline mode.
  `Kernel.snapshot()` seals it in the worker and records its state in the
  snapshot; on restore the worker rebuilds the disk from the spec and
  `snapshotDiskMismatch()` refuses a store whose identity or write generation
  moved on (the data-disk `CowDisk` has no `stamp`; that field is for a
  `DistroDisk`). The SDK reads `WorkerKernel.disks` (`DiskState.persistent`)
  after boot to report `persistence.snapshot` honestly. A worker restore
  cannot accept a `MachineSpec.dataDisk` object (Unkernel refuses BlockDevice
  objects across the worker boundary); `persistence: true` reopens the store
  instead, and the SDK refuses `dataDisk` + `worker` explicitly.
- **Inline custom kernels** (`kernelUrl`, `worker: false`) load their module
  once in the SDK (`loadKernelModule()` from `unkernel/web`), read its
  `unkernel.datadisk` template, open the data disk with `openDataDisk()`, and
  pass both the compiled module and the `CowDisk` to `createKernel()`. The
  SDK therefore holds the disk and reports `persistence.snapshot: true` just
  like the bundled kernel.

The demo stores the runtime fields (`worker`, `cpus`, `kernelUrl`) with a
streamed snapshot so an in-session or after-reload resume reconstructs the
same worker/SMP/custom-kernel machine; a worker snapshot omits the host 9p
mount. Streaming snapshot formats, chunk verification and the crash-safe store
are unchanged (ADR-0015).

The remaining upstream limitation is Unkernel's own copy of guest memory
(ADR-0015), plus in worker mode Unkernel keeps `opts.restore.memory` after a
restore. See ADR-0015 for the exact Unkernel API change needed.
