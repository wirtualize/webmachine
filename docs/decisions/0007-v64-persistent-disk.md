# ADR-0007: A persistent IndexedDB disk for v64

- Status: accepted
- Date: 2026-11-28

## Context

v64's public V86 config gives a disk only as an in-memory `ArrayBuffer`
(1–4096 MiB, lost on reload) or a read-only/URL image. Windows 10 x64 Setup
needs a writable target larger than 4 GiB that survives the many minutes — and
any reload — of an install.

v64's disk layer does accept a buffer object of its own that implements
`get`/`set`/`load` plus the write-back contract (`flush`, `close`, `mark`,
`generation`, `get_state`, `set_state`, `check_state`), with `generation` as a
function. That is the extension point, so no emulator patch is required.

## Decision

Add `IdbDisk` (`packages/v64/src/idb-disk.ts`): a sparse, persistent write-back
disk over IndexedDB.

- 1 MiB chunks, one database per disk name (`v64-disk:<name>`); only written
  chunks are stored and unwritten ranges read as zeroes.
- Each chunk write is its own IndexedDB transaction; writes are serialised
  through a promise queue so transactions cannot interleave.
- `generation()` increments after each completed `set()`; `mark`,
  `get_state`, `set_state` and `check_state` implement the snapshot contract.
- `flush` is a no-op because a chunk is committed before `set()` resolves;
  `get_buffer` (whole-image reads) is refused above 256 MiB.
- `deleteIdbDisk(name)` removes the database for a clean reinstall.

The SDK exposes it as `V64BootSpec.disk.backend: "idb"` with a stable `name`
(default `v64-hda`) and a 1–65536 MiB range; `"memory"` keeps the
non-persistent `ArrayBuffer` path at ≤4096 MiB. `capabilities.persistence`
reports `["idb-disk"]` (or `["memory-disk"]`).

## How it is wired

- `V64BootSpec` calls: 24 GiB `hda` (`disk=24576`), `backend: "idb"`, name
  `win10-hda`; `cpus: 1`; `acpi: true`.
- CD-first boot (`boot_order: 0x123`); the ISO is still v64's streamed
  `cdrom` with HTTP Range and a probed size.
- `waitForLogin: false`, `autoLogin: false`, empty `cmdline`: the installer has
  no serial shell, so `running` means the emulator started, not that Setup
  drew. The SDK sends one Enter when it sees "Press any key to boot from CD"
  (or ISOLINUX `boot:`), which is the only scripted interaction.
- The lab pages select the backend from the query string:
  `/v64.html?disk=<MiB>&backend=idb&diskname=<name>` and
  `/windows.html?disk=24576&mem=2048&iso=/win10.iso&diskname=win10-hda`.
- The Windows 10 x64 ISO is served at `/win10.iso` by a dev/preview Range
  middleware in `apps/web/vite.config.ts` from `/home/agent/assets/win10-22h2.iso`.
  It is deliberately outside `public/`, so a production build never copies the
  6.1 GB image into `dist`.

## Evidence

- Manual probe: a random sector written from the guest read back identical
  after a page reload. This shows the IndexedDB disk survives a reload; it is
  not an automated test.
- Opt-in gate: `WM_WIN10=1 pnpm exec playwright test --project=chromium
  tests/browser/windows-setup.spec.ts`. It waits up to 300 s for
  `state === "running"`, then polls the canvas PNG data URL for up to 10 min
  until it exceeds 45,000 chars. It asserts `capabilities.cpus === 1`,
  `persistence === ["idb-disk"]`, a 1024×768 canvas with >1,000 lit pixels and
  a real PNG. One measured run reached the genuine Windows Setup language
  screen in about 3.6 min; the README records roughly 3–5 min across manual
  runs. Without `WM_WIN10=1` (or the ISO) the test skips immediately.

## Open question: IDE vs q35/AHCI

On the default i440fx IDE controller, Win10 Setup shows an empty disk list
("media driver missing"): the 24 GiB IDB disk is attached, but the installer
does not see it. `machineType: "q35"` (ICH9 AHCI/PCIe, which requires ACPI) was
added since the first draft, but the storage path has not been shown to reach
the disk-selection screen, let alone partition or install. This is unresolved,
not a fix.

## Consequences and limits

- One emulated CPU with `smp: false`; the SDK rejects `cpus !== 1` because 2+
  cores stall the ISOLINUX ISO boot path. Every Setup screen is slow.
- No guest network (`net_device: none`, `network: []`), no audio, no USB, no
  GPU, and input only as PS/2 scancodes. `exec` and serial login do not apply
  to the installer.
- No snapshots of the IDB disk: `capabilities.snapshots` is false and
  `get_buffer` is limited to 256 MiB.
- 1 MiB chunk granularity means a real installation writes many chunks;
  IndexedDB quota, eviction and "clear site data" can destroy the disk.
- Writes commit per transaction and `flush` does nothing; there is no batching,
  so a crash inside a multi-chunk `set()` can leave it partially applied.
- No installation, partition, reboot-to-desktop or performance claim. The gate
  ends at the Setup language screen.
- ISO streaming needs HTTP Range; a server that ignores `Range` is unsupported.

## References

- `packages/v64/src/idb-disk.ts`, `packages/v64/src/machine.ts`,
  `packages/v64/src/types.ts`
- `apps/web/src/windows-demo.ts`, `apps/web/src/v64-demo.ts`,
  `apps/web/vite.config.ts`
- `experiments/windows/README.md`, `tests/browser/windows-setup.spec.ts`
- ADR-0002 (x86 backend), ADR-0003 (persistent disk snapshots)
