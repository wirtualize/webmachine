# Windows 11 25H2 OOBE default-account failure 0x80070015 (offline root cause)

Date: 2026-12-31 · Research only, no boot. No tracked code changed.
Worktree branch: `research/oobe-account-not-ready` (from `main` `b8f82cb`).

## Verdict

`msoobe.exe` fails in `TASK PrepareUserOOBE` at `LoadUserProfileW` for the
temporary account `defaultuser0`. The call returns
`0x80070015` = `HRESULT_FROM_WIN32(21)` = `ERROR_NOT_READY` ("The device is not
ready"). It is **not** a storage-device error and **not** a missing service,
driver or virtio device: `ProfSvc` (the User Profile Service) is running and
answers, but its `LoadUserProfile` RPC deliberately returns
`ERROR_NOT_READY` while `HKLM\SYSTEM\Setup\SystemSetupInProgress == 1`.

The installed `win25-v2` disk had `SystemSetupInProgress = 1` because the
nano11 image ships it as 1 and the lab's offline `ChildCompletion` patch
skipped `C:\Windows\System32\oobe\setup.exe` (the specialize pass that clears
it). The working Windows 10 LTSC OOBE in this lab had
`SystemSetupInProgress = 0` while `OOBEInProgress = 1`. After the Shift+F10
console set `SystemSetupInProgress = 0` and rebooted, profile creation for
Administrator succeeded (`Welcome` -> `explorer.exe`).

**Minimal fix (offline):** in the installed disk's
`\Windows\System32\config\SYSTEM` hive set
`Setup\SystemSetupInProgress = 0` before the OOBE boot, together with the
existing `Setup\Status\ChildCompletion\setup.exe = 3` / `oobe.exe = 3` edit.
Do **not** set `OOBEInProgress = 0` / `SkipMachineOOBE` if OOBE is meant to
run. This edit has not been boot-tested in this offline task.

## Method

All evidence is read from committed logs/results, offline hive dumps and the
unmodified ISO, with no guest boot:

- Committed logs/results under
  `experiments/windows/nano11/results/2026-12-29-25h2-*` and
  `experiments/windows/nano11/FAT-MEDIA.md` (2026-12-24/29 sections).
- The exact image `/home/agent/assets/nano11-25h2.iso` (SHA-256
  `a1e0614372768cbe2d24de74b78a4a97bc1017ea5080dfed1d2125e4a527eb1a`):
  `sources/install.esd` (index 1, Windows 11 Pro, 10.0.26200.x) was extracted
  with `wimlib-imagex` (private copy in `/home/agent/.cache/wm-tools/wimtools`)
  and its `SYSTEM`/`SOFTWARE` hives and `oobe` binaries inspected.
- Offline hive dumps of `win25-v2` left by lane A under
  `/home/agent/.t3/tmp/laneA/` (outside git, read-only):
  `current25/` (before the 2026-12-29 ChildCompletion fix),
  `current25/SYSTEM.fixed` (after it), `after12/` (after run A failed) and
  `after13/` (after the console skip and reboot). `hivexsh` was used to read
  them.
- `msoobeplugins.dll`, `userenv.dll` and `profsvc.dll` from the same
  `install.esd` were disassembled with `pefile` + `capstone` to identify the
  exact call and gate.

## Evidence

### 1. The failing operation is `LoadUserProfileW`, after the account exists

Run A (`2026-12-29-25h2-oobe-unattendgc-setupact.log`):

```
358 2026-12-29 15:14:39, Info [msoobe.exe] TASK: Begin running task PrepareUserOOBE...
359 2026-12-29 15:14:39, Info [msoobe.exe] Creating a new default account
429 2026-12-29 15:15:30, Info [msoobe.exe] Not setting autologon for new local user. e.g. upgrade, domain-joined, or system-managed user.
430 2026-12-29 15:15:37, Info [msoobe.exe] Service profsvc is already running without invoking StartService()
431 2026-12-29 15:15:37, Info [msoobe.exe] Beginning wait for service profsvc (initial state SERVICE_RUNNING, desired state SERVICE_RUNNING)
432 2026-12-29 15:15:37, Info [msoobe.exe] Service profsvc successfully reports in state SERVICE_RUNNING
433 2026-12-29 15:15:37, Error [msoobe.exe] Failed to create the default account with hr=0x80070015
434 2026-12-29 15:15:37, Error [msoobe.exe] TASK: End failed running task PrepareUserOOBE with hr=0x80070015.
```

Run B (`2026-12-29-25h2-run13-unattendgc-setupact.log`) shows the same path
and proves the account itself was created/deleted successfully:

```
719 2026-12-29 18:41:23, Info [msoobe.exe] Deleting existing default account
720 2026-12-29 18:41:23, Info [msoobe.exe] Deleting the default user account with name = defaultuser0
721 2026-12-29 18:41:24, Info [msoobe.exe] Successfully deleting the default user account with deleteStatus = 0
722 2026-12-29 18:41:25, Info [msoobe.exe] Creating a new default account
723 2026-12-29 18:42:07, Info [msoobe.exe] Not setting autologon for new local user. e.g. upgrade, domain-joined, or system-managed user.
724 2026-12-29 18:42:12, Info [msoobe.exe] Service profsvc is already running without invoking StartService()
725 2026-12-29 18:42:12, Info [msoobe.exe] Beginning wait for service profsvc (initial state SERVICE_RUNNING, desired state SERVICE_RUNNING)
726 2026-12-29 18:42:12, Info [msoobe.exe] Service profsvc successfully reports in state SERVICE_RUNNING
727 2026-12-29 18:42:13, Error [msoobe.exe] Failed to create the default account with hr=0x80070015
```

`defaultuser0` existed from run A and was deleted with `deleteStatus = 0`;
`LogonUserW` also succeeded before the failure (see below), so SAM/LSA account
creation is not the failure. The log message `Default account: %s is created
successfully` (which would follow the profile load) never appears.

Disassembly of `msoobeplugins.dll` (RVA = VA - `0x180000000`):

- `PrepareUserOOBE` at `0x1800561b0`: `0x180056225` logs
  `Creating a new default account`; `0x1800562d9` calls the local-user helper
  (which logs `Not setting autologon...` at `0x1800348e5`); `0x1800563a7`
  calls `ADVAPI32!LogonUserW`; `0x1800563d0` waits for `profsvc`;
  **`0x180056412` calls `USERENV!LoadUserProfileW`**.
- On `LoadUserProfileW` returning FALSE, `0x180019a90` converts
  `GetLastError()` to an HRESULT (`0x18000ace8`), and `0x180056275` logs
  `Failed to create the default account with hr=0x%08X` at source
  `shell\oobe\machine\plugins\useroobepreparation\prepareuseroobetask.cpp`.
  The error branch is at `0x18005642f` (line `0x70`), immediately after the
  `LoadUserProfileW` call. This matches the log order exactly: account
  created -> autologon message -> profsvc wait -> failure.

### 2. `0x80070015` is an explicit `ProfSvc` gate on `SystemSetupInProgress`

`userenv!LoadUserProfileW` (`userenv.dll` `0x180004510`) calls the profile
RPC client (`0x180004544` -> `0x180004fb4` -> `0x180004d54` ->
`0x180005148`), which issues `NdrClientCall3` with `edx = 0` (opnum 0) at
`0x180005293` (`0x180005260`). `profsvc.dll`'s RPC dispatch table at
`0x1800576d0` has `0x180005650` as entry 0.

`profsvc.dll` function `0x180005650` begins by reading
`HKLM\SYSTEM\Setup\SystemSetupInProgress` (`RegGetValueW` at
`0x1800056a6`, strings `SystemSetupInProgress` at `0x180062b50` and
`System\Setup` at `0x180062b80`). If it is `REG_DWORD` value `1` (or the
string `"1"`), it jumps to `0x180005917`:

```
180005917: mov eax, 0x80070015
18000591c: jmp 0x180005898   ; return
```

That is the exact HRESULT in the msoobe log. This is a deterministic state
gate in the OS binary, not a timeout: the log shows ProfSvc already
`SERVICE_RUNNING` (`18:42:12`) and the failure one second later
(`18:42:13`). The same binary gate exists in the image used for the working
LTSC OOBE; LTSC simply had `SystemSetupInProgress = 0` at OOBE time.

### 3. The disk had `SystemSetupInProgress = 1`; why

Hive reads (`hivexsh`, `cd Setup; lsval`):

| Hive | SystemSetupInProgress | SetupType | SetupPhase | OOBEInProgress | CmdLine |
| --- | ---: | ---: | ---: | ---: | --- |
| `install.esd` image SYSTEM | **1** | 1 | 4 | 1 | `oobe\windeploy.exe` |
| `laneA/current25/...SYSTEM` (before 12-29 fix) | **1** | 2 | 4 | 1 | `oobe\windeploy.exe` |
| `laneA/current25/SYSTEM.fixed` (after ChildCompletion patch) | **1** | 2 | 4 | 1 | `oobe\windeploy.exe` |
| `laneA/after12/...SYSTEM` (after run A failed) | **1** | 2 | 4 | 1 | `oobe\windeploy.exe` |
| `laneA/after13/...SYSTEM` (after console + reboot) | **0** | 0 | 4 | 0 | absent |
| working LTSC OOBE (`experiments/windows/oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json`, `registry_before`) | **0** | 2 | 4 | 1 | `oobe\windeploy.exe` |

The image also has `Status\SysprepStatus\GeneralizationState = 4` and no
`Setup\Status\ChildCompletion` key. Why the flag stayed 1:

- The 2026-12-24 run let `windeploy.exe` launch `oobe\setup.exe`
  (`2026-12-29-25h2-oobe-unattendgc-setupact.log` lines 7-9:
  `Found generalization state [0x4], setup.exe completion flag [False] -->
  launching setup.exe`). That `setup.exe` started specialize
  (`laneA/current25/Windows__Panther__setupact.log`: `SYSPRP
  Callback_Specialize` 04:43:26, action execution 04:55:35) and stalled in
  `SYSPRP SPPNP` device installation at `Total = 6, Complete = 4` at
  05:08:55; it never finished, so it never cleared `SystemSetupInProgress`.
- The 2026-12-29 offline recovery (`winpe/fix-oobe.cmd`, FAT-MEDIA.md
  1500-1511) only set `ChildCompletion\setup.exe = 3` and `oobe.exe = 3`.
  With that flag, `windeploy.exe` skips `setup.exe` and launches
  `oobeldr.exe /system` directly
  (`2026-12-29-25h2-run13-unattendgc-setupact.log` lines 470-485), so nothing
  clears `SystemSetupInProgress`; `SYSTEM.fixed` still reads 1.
- The LTSC control disk went through a normal Setup/specialize and has
  `SystemSetupInProgress = 0` during OOBE; its OOBE reached the desktop.
- After the console set `SystemSetupInProgress = 0` (and the skip keys) and
  rebooted, the Administrator first logon created a profile and reached
  `Welcome` -> `explorer.exe` (FAT-MEDIA 2026-12-29 Run B).

### 4. What this is not

- **Not ProfSvc down / a missing service.** ProfSvc is `SERVICE_RUNNING`
  at both failures; its dependencies (`RpcSs`, `SamSs`, `UserManager`, etc.)
  are present in the image SYSTEM hive with normal start types. The error is
  the explicit `SystemSetupInProgress` branch in `profsvc.dll`.
- **Not a v64 device, virtio driver or storage error.** No bugcheck or reset
  in either run; the error is a constant returned by a registry check, and
  the same binaries/registry path work when the flag is 0. `0x80070015` is
  merely `ERROR_NOT_READY`, not an actual device error here.
- **Not nano11 component stripping.** The image has `profsvc.dll`,
  `userenv.dll`, `msoobeplugins.dll`, `C:\Users\Default\NTUSER.DAT`,
  `ProfilesDirectory=%SystemDrive%\Users` and all `oobe` binaries. The
  blocking state (`SystemSetupInProgress=1`) is a setup-state value also
  present in the unmodified nano11 image, and is not caused by a removed
  file. The other service-wait errors in `setuperr.log`
  (`audiosrv`/`netprofm`/`Schedule`/`Themes`/`w32time` timeouts `0x8007041D`,
  `appxsvc` `0x8007042C`) are non-fatal and occur before/after the
  `LoadUserProfileW` path; they are consistent with the slow 2-vCPU guest,
  not with the deterministic `0x80070015`.
- **Not primarily an unattend problem**, although the answer file was also
  not applied: `2026-12-29-25h2-oobe-unattendgc-setupact.log` line 115
  records `Found no unattend file for oobeSystem pass; skipping pass.` The
  image has no `C:\Windows\Panther` directory and `win25-v2` was host-applied
  over LTSC, so `Autounattend.xml`'s oobeSystem `LocalAccount wm`/`AutoLogon`
  never ran. Even with an answer file, the binary gate still requires
  `SystemSetupInProgress=0` for the `defaultuser0` profile call.

## Proposed minimal fix

### Primary (offline SYSTEM hive edit; proven gate)

Before the first OOBE boot, on the installed Windows volume's
`\Windows\System32\config\SYSTEM` hive, set
`Setup\SystemSetupInProgress` to `REG_DWORD 0`, keeping the existing
`ChildCompletion` fix and keeping OOBE enabled:

```cmd
:: In WinPE (or any offline Windows) against the installed volume C:
reg load HKLM\WMSYS C:\Windows\System32\config\SYSTEM
reg add "HKLM\WMSYS\Setup" /v SystemSetupInProgress /t REG_DWORD /d 0 /f
reg unload HKLM\WMSYS
```

Host-side, using the lab's hivex Python module on the extracted hive (or
`hivexregedit --merge`); note plain `hivexsh setval` replaces all values of
the key, so do not use it blindly:

```python
import hivex
h = hivex.Hivex("SYSTEM", write=True)
node = h.root()
for part in ("Setup",):
    node = h.node_get_child(node, part)
h.set_value(node, "SystemSetupInProgress", 4, b"\x00\x00\x00\x00")
h.commit(None)
```

Target state (matching the working LTSC OOBE pre-state) before boot:

```
HKLM\SYSTEM\Setup\CmdLine               = oobe\windeploy.exe
HKLM\SYSTEM\Setup\OOBEInProgress        = 1
HKLM\SYSTEM\Setup\SetupType             = 2   (1 also observed; not the gate)
HKLM\SYSTEM\Setup\SetupPhase            = 4
HKLM\SYSTEM\Setup\SystemSetupInProgress = 0   <-- the fix
HKLM\SYSTEM\Setup\Status\ChildCompletion\setup.exe = 3
HKLM\SYSTEM\Setup\Status\ChildCompletion\oobe.exe  = 3
```

Do **not** write `SetupType=0`, `OOBEInProgress=0`, `SkipMachineOOBE=1`,
`SkipUserOOBE=1` or delete `CmdLine` if OOBE is supposed to complete. With
`SystemSetupInProgress=0`, `ProfSvc`'s `LoadUserProfile` RPC passes the gate
at `0x180005917`, `msoobe`'s `LoadUserProfileW` can create/load
`defaultuser0`, and `PrepareUserOOBE` can log
`Default account: defaultuser0 is created successfully`.

Alternative: let `setup.exe` specialize finish normally instead of bypassing
it with `ChildCompletion\setup.exe=3`; it clears `SystemSetupInProgress`
itself. That is slower and was stalled at PnP 4/6 in the 2026-12-24 run.

### Optional: make the answer file effective

If the lab wants unattended `wm` creation/autologon, copy the oobeSystem
answer file to the installed disk as `C:\Windows\Panther\unattend.xml`
(usually `C:\Windows\Panther\unattend.xml`) before the OOBE boot, or apply it
with `sysprep /oobe /reboot /unattend:...`. That fixes the `Found no unattend
file for oobeSystem pass` line; it is not a substitute for
`SystemSetupInProgress=0` because the `LoadUserProfile` gate is in `profsvc`,
not in unattend processing.

## Confidence and limitations

- **High confidence (offline proof):** the failing call is
  `LoadUserProfileW`; `profsvc.dll` returns `0x80070015` exactly when
  `SystemSetupInProgress=1`; `win25-v2` had 1 before the console and 0 after;
  the image ships 1 and the `ChildCompletion` bypass skipped `setup.exe`.
- **Not boot-verified:** the one-line offline `SystemSetupInProgress=0` edit
  was not booted in this task (offline mission; another worker was using
  `profile-nano11`). Residual risks: OOBE may still pause on the slow service
  start timeouts (`audiosrv`, `Schedule`, `Themes`, `netprofm`, `w32time`,
  `appxsvc`), and without a staged answer file OOBE will still show the
  LocalUser page rather than auto-creating `wm`. The default-account
  `0x80070015` blocker itself is removed by the gate value.
- The pre-console value on `win25-v2` is read from the offline hive dumps
  (`laneA/current25`, `laneA/after12`), not from a console query in the run
  log; the console actions only show the writes. Those dumps are outside git.
- No browser/VM tests were run; validation was `pnpm build`, `pnpm typecheck`,
  `pnpm test` and `pnpm check:syntax` only.

## Evidence index

- `experiments/windows/nano11/results/2026-12-29-25h2-oobe-unattendgc-setupact.log`
  lines 358-359, 429-436; `...setuperr.log` lines 8-13.
- `experiments/windows/nano11/results/2026-12-29-25h2-run13-unattendgc-setupact.log`
  lines 470-485, 718-730; `...setuperr.log` lines 20-27.
- `experiments/windows/nano11/results/2026-12-29-25h2-oobe-to-signin.json`,
  `2026-12-29-25h2-console-actions.txt`.
- `experiments/windows/nano11/FAT-MEDIA.md` lines 1500-1598; `winpe/fix-oobe.cmd`.
- `experiments/windows/oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json`
  (`registry_before.SystemSetupInProgress = 0`).
- `/home/agent/assets/nano11-25h2.iso` -> `sources/install.esd` image 1:
  `Windows/System32/config/SYSTEM` (`Setup\SystemSetupInProgress=1`),
  `Windows/System32/oobe/msoobeplugins.dll`, `Windows/System32/userenv.dll`,
  `Windows/System32/profsvc.dll`.
- `/home/agent/.t3/tmp/laneA/current25/{Windows__System32__config__SYSTEM,
  SYSTEM.orig,SYSTEM.fixed}`, `after12/Windows__System32__config__SYSTEM`,
  `after13/Windows__System32__config__SYSTEM`,
  `current25/Windows__Panther__setupact.log`.
