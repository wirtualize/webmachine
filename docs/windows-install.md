# Installing Windows 10 in the browser (v64)

This is the measured recipe for the Windows 10 Enterprise LTSC 2021 install in
`experiments/windows/`. It is a lab result on a stripped tiny10 image, not a
general Windows support claim: Start/search do not open, nothing is activated,
Windows Update is not completed, and the guest runs at full emulation speed.

Status 2026-11-30: **installs, first-boots, binds a NIC and reaches a
local-account Explorer desktop.** Evidence: `experiments/windows/media/`
(install/first boot), `experiments/windows/driver/` (NIC), and
`experiments/windows/oobe/` (desktop).

## Why the obvious path fails

1. **The media is UDF-only.** The staged tiny10/win10 ISOs carry a stub
   ISO9660 tree; WinPE mounts CDFS, has no UDF service, and cannot read
   `sources\install.esd`. Rebuild the tree as ISO9660 + Joliet (keep El Torito)
   with `experiments/windows/media/build-readable-iso.py`.
2. **The image edition must match the key.** The ESD contains one image,
   `EnterpriseS` (“Windows 10 Enterprise LTSC 2021”, build 19044). A Home key
   constrains Setup to `EditionID=Core` and it stops at “No images are
   available”. Use the EnterpriseS KMS client key
   `M7XTQ-FN8P6-TTKYV-9D4CC-J462D` in the answer file (or select by
   `/IMAGE/NAME`).
3. **IndexedDB is evictable.** A 40 GiB disk grows to ~5.1 GB and a 2 h apply
   can lose it to storage pressure. The pages call
   `navigator.storage.persist()`; a bare `127.0.0.1` origin is often denied, so
   the lab holds a CDP `durableStorage` grant with
   `unattended/storage-keeper.mjs` and launches Chromium with
   `--unlimited-storage` (`unattended/browser.mjs`).
4. **The tiny10 image has no e1000 driver.** The NIC enumerates but Windows has
   no package. The driver CD built by `experiments/windows/driver/` supplies a
   signed Intel PRO/1000 driver from the Microsoft Update Catalog.

## Prerequisites

- v64 assets: `pnpm setup:v64 && pnpm setup:v64-demo` (pinned build, BIOS,
  OVMF, Alpine).
- A readable installer ISO: see `experiments/windows/media/README.md`
  (`build-readable-iso.py`, ~3.8 GB output, not committed).
- A 40 GiB IndexedDB disk profile and ~7 GB free host disk.
- The Wisp relay for networking: `pnpm wisp` (or a relay URL the page may
  reach). Public TCP egress only; DNS is the browser's DoH.

## Steps

1. **Install.** Serve the app, open `/windows.html` and set:
   `?machine=q35&disk=40960&mem=2048&iso=/tiny10.iso&diskname=<name>` plus
   `?boot=cd` (default). Boot WinPE, open a console with Shift+F10, and run
   `X:\sources\setup.exe /unattend:D:\unattend.xml`. The answer file in
   `experiments/windows/unattended/unattend.xml` contains the image index,
   `DiskConfiguration` (`CreatePartition`/`ModifyPartition`), the EnterpriseS
   key and EULA acceptance.
2. **Wait.** Copying files plus “Getting files ready for installation” took
   **2 h 06 min** at ~0.8 points/min on one vCPU, peaking at ~5.1 GB in
   IndexedDB. Do not close the tab; check `storage: persistent` in the status
   bar first.
3. **First boot.** Setup reboots into the installed disk: “Getting devices
   ready” → “Getting ready” → OOBE. Boot HD-first with `?boot=hd` (the ISO may
   stay attached for tools; `?iso=none` attaches no CD).
4. **Network.** Attach the driver CD from `experiments/windows/driver/`,
   request `?net=wisp&wisp=wisp://127.0.0.1:6001/`, and at the OOBE console run
   `pnputil /add-driver D:\e1g6032e.inf /install`. `ipconfig` should show the
   Intel PRO/1000 with `192.168.86.100/24`, gateway/DNS `192.168.86.1`, and
   `curl http://example.com` returns the real page.
5. **Local account + OOBE.** At the OOBE console:
   `net user wm <password> /add`, `net localgroup administrators wm /add`, then
   set `HKLM\SYSTEM\Setup` `SetupType=0`, `SystemSetupInProgress=0`,
   `OOBEInProgress=0`, `ChildCompletion\setup.exe=3`, optionally
   `SkipMachineOOBE`/`SkipUserOOBE=1` and autologon, and reboot. One further
   OOBE update pass completes; the sign-in screen lists `wm`, and the password
   reaches an Explorer desktop.
   Scripts and evidence: `experiments/windows/oobe/`.
6. **Verify.** In a wm console: `whoami`, `ver`, `query session`,
   `tasklist | findstr explorer`, `ipconfig`. The measured run reported
   `desktop-8ao4eh5\wm`, `10.0.19044.3324`, `console wm 1 Active`, and
   `explorer.exe`/`dwm.exe`/`sihost.exe`.

## Honest limits

- tiny10 is stripped: Start/search do not open; apps must be launched from Task
  Manager → Run new task. No activation, update completion, post-logon reboot
  or shutdown is claimed.
- Input latency reaches minutes under full emulation; the guest peeks at 100%
  CPU with near-continuous sparse-disk writes.
- The NIC is e1000 + Wisp: public TCP egress only, no inbound/UDP/IPv6.
- Secure Boot is wired but not gated; this install uses SeaBIOS. TPM 2.0 is
  gated separately (`pnpm test:v64-tpm`, `test:v64-tpm-uefi`).
- Official Windows 10 22H2 media is still UDF-only locally; the tested install
  is the rebuilt tiny10 LTSC image. A non-stripped image remains open.
- 2 vCPUs: the same disk boots with `?cpus=2&smpjit=1`
  (`V64BootSpec.smpJit` → v64 `experimental_smp_jit`). Both APs run, the lock
  screen renders at 6.4–7.1 min, the guest reports `NUMBER_OF_PROCESSORS=2` and
  `wmic cpu` 2 cores / 2 logical processors, and the `wm` desktop is reached at
  **16.3 min** (about 1.3× the ~12–12.5 min 1-CPU JIT boot). Without the JIT,
  2 interpreted vCPUs reached no sign-in in 62.6 min. One profile, one run;
  upstream still calls the multicore JIT experimental and `parallel: true`
  vCPU workers are not measured. See `experiments/windows/smp/`.
