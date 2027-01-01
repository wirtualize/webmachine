# Windows 11 25H2 nano11 shell crash loop — Phase 3 investigation (2026-12-31 21:30Z – 2027-01-01 00:40Z)

Status: **root cause narrowed, no working shell/taskbar fix boot-tested**. The
shell crashes are real `c0000409` fail-fasts in `ShellHost.exe` / `Explorer.EXE`;
the 25H2 nano11 image registers AppX packages for **SYSTEM only**, not for the
interactive Administrator. Forcing per-user registration is possible (Task
Manager triggered `Microsoft.UI.Xaml.CBS` for Administrator) but is very slow
and was not completed for the taskbar packages before the guest hit an
unrelated critical-process bugcheck (`0xEF`). Taskbar/Start/Win+R were **not**
observed working.

## Evidence chain

### 1. Crash signatures (WER + event logs)

`2026-12-31-25h2-shell-wer.txt` (decoded UTF-16 WER reports):

| Process | Exception | Fault module | Fault offset | Exception data |
|---|---|---|---|---|
| `ShellHost.exe` | `c0000409` (BEX64) | `ControlCenter.dll` (WER version 0.0.0.0, timestamp `a33ff3fb`) | `0x123066` | `0x7` (`FAST_FAIL_FATAL_APP_EXIT`) |
| `Explorer.EXE` | `c0000409` (BEX64) | `Explorer.EXE` (`10.0.26100.5074`, timestamp `affdcb8f`) | `0xd7384` | `0x7` |

Application Error 1000 for `Explorer.EXE` is also in
`2026-12-31-25h2-shell-events.txt` (run7, 23:26:07.032Z, `ExceptionCode=c0000409`,
`FaultingOffset=00000000000d7384`). `ControlCenter.dll` on disk has no PE
resource directory, so WER's `0.0.0.0` is expected; all its imports resolve.

### 2. Static disassembly of the fail-fast sites

- **ShellHost / ControlCenter.dll**: `0x180122f90` retries
  `AddDependencyToProcessPackageGraph(L"Microsoft.UI.Xaml.CBS_8wekyb3d8bbwe")`
  seven times at 5 s intervals, then calls the fail-fast helper at
  `0x180123061` (`XamlApplication.cpp:143`, exception data 7).
- **Explorer.EXE**: `0x1400d71c1` calls `0x140086fd4` (COM vtable + 0x30) with
  `"WindowsUdk.UI.Shell.TaskbarControllerExtension"`, `"Taskbar"`, and
  `"com.microsoft.windows.extensions.xaml.taskbar"`, then fails fast at
  `0x1400d737f` via helper `0x1400a74e0` setting `0x8000ffff`
  (`tray.cpp:737`).
- `com.microsoft.windows.extensions.xaml.taskbar` is declared in the
  `MicrosoftWindows.Client.CBS` and `MicrosoftWindows.Client.Core` manifests
  (both present on disk under `C:\Windows\SystemApps\...`), but neither package
  is registered for Administrator.

### 3. StateRepository proves per-user AppX registration is missing

`2026-12-31-25h2-shell-srd-queries.txt` (SQLite on
`StateRepository-Machine.srd` + `-wal`):

- User rows: user 1 SID `010100000000000512000000` = **SYSTEM**;
  user 2 SID `010500000000000515000000EB0BDB73E48C84858C526A63F4010000` =
  **Administrator** (`…-500`).
- After run3 (`p3-srd`): `PackageUser per user: [(1, 75)]` — **user 2 has zero
  packages**.
- After run5/run6: user 2 gained only
  `Microsoft.UI.Xaml.CBS_9.2504.3002.0_x64__8wekyb3d8bbwe`.
- After run7/run8/run9: user 2 has 2 packages (`Microsoft.UI.Xaml.CBS` and
  `Microsoft.Windows.AugLoop.CBS`), still none of Client.Core / Client.CBS /
  ShellExperienceHost / StartMenuExperienceHost.

### 4. AppX deployment events show why registration did not happen automatically

`2026-12-31-25h2-shell-events.txt`:

- Run5 (22:33:16–22:34:24Z) and run7 (23:20:31–23:20:39Z): AppXDeploymentServer
  events **856/857** report `FoundState=False` for 36 package families for
  Administrator SID `…-500` (including `Microsoft.UI.Xaml.CBS`,
  `MicrosoftWindows.Client.Core`, `MicrosoftWindows.Client.CBS`,
  `ShellExperienceHost`, `StartMenuExperienceHost`). These are queries, not
  registrations.
- Run5: launching Task Manager triggered a real per-user registration:
  - **22:37:59.195Z event 400**: `Microsoft.UI.Xaml.CBS`, `CallingProcess=Taskmgr.exe`.
  - **22:38:02.571Z event 613**: overall time **244,140 ms**, with
    **`Check approval cost: 187,235 ms`** (StateRepository/AppX approval path).
- Run6: State Repository Service hang: SCM **7022** at 22:56:54.312Z,
  AppXSVC 7001 dependency failure at 22:57:12.574Z, DCOM 10010
  `Windows.Internal.StateRepository.Application` / `AppExtension` at
  22:54:54/22:56:55Z, and WER 1001 `ServiceHang StateRepository`
  (`windows.staterepository.dll 10.0.26100.5074`, P4=20) at 22:57:12.329Z.
  No AppX package registration completed during that boot.

### 5. Source media comparison (nano11 vs 24H2)

- `Microsoft.UI.Xaml.CBS` is **complete** in the nano11 image/ESD
  (`AppxManifest.xml`, `Microsoft.UI.Xaml.dll`, winmd, `resources.pri`) and is
  machine-registered; the defect is per-user registration, not missing files.
- `MicrosoftWindows.Client.AIX_cw5n1h2txyewy` is **stripped** in nano11
  (only Assets/VCLibs; no `AppxManifest.xml`/`AppxBlockMap`/`AppxSignature`/
  `resources.pri`/pris). 24H2 `install24.wim` has the package files but its
  manifest lacks `AIXApp`. This debloat may be a separate defect but is not the
  first-order cause of the `Microsoft.UI.Xaml.CBS` / taskbar extension crashes.

### 6. Attempts to force per-user registration (run6–run9)

All runs used `run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048
--disk 12289 --diskname win25-v2 --port 4310 --parallel --bare-metal --no-hpet`
with offline `SOFTWARE` hive edits written via `idb-ntfs` and verified by
read-back:

- **Run5** (`22:14:38–22:39:43Z`): attempted `AutoAdminLogon=wm` patch. It did
  **not** create/log in `wm` (no `wm` profile/SID; only Administrator SID
  `…-500` logged in). Task Manager launched at 22:29:35Z and its dependency
  caused the 244 s `Microsoft.UI.Xaml.CBS` registration above.
- **Run6** (`22:41:00–23:00:04Z`): long `Userinit` injection (PowerShell
  `Add-AppxPackage` loop, 479 chars). No `C:\wm-reg.log`, no PowerShell process;
  StateRepository hang above. Injection ineffective.
- **Run7** (`23:02:58–23:29:03Z`): shorter `Userinit` injection
  (`cmd.exe /c copy hosts C:\wm.ps1 & powershell.exe -File C:\wm.ps1`, 167
  chars). Still no `C:\wm.ps1`, no `C:\wm-reg.log`, no cmd/PowerShell process.
  Explorer still crashed (`c0000409`, offset `0xd7384`, 23:26:07.032Z); user 2
  ended with XAML.CBS + AugLoop.CBS.
- **Run8** (`23:30:13–23:54:18Z`): `Winlogon\Shell` override to
  `cmd.exe /c copy ... & powershell.exe -File ...`, `Userinit` restored to
  default. No `C:\wm.ps1`/`C:\wm-reg.log`, no cmd/PowerShell process; Explorer
  still ran (fallback) and screen stayed black+cursor. Shell override was not
  executed as intended.
- **Run9** (`23:56:06Z–00:36:44Z`): restored default `Shell=explorer.exe` and
  `Userinit=userinit.exe,`. First login (Administrator, ~00:05:30Z) reached a
  black desktop with a dialog at ~00:17:01Z; the guest then reset via port
  `0xcf9` at **00:17:04.898Z** with bugcheck **0xEF CRITICAL_PROCESS_DIED**
  (WER 1001 at 00:21:15.961Z, minidump
  `C:\Windows\Minidump\010127-225843-01.dmp`; see
  `2026-12-31-25h2-shell-minidump.txt`). Application log shows
  `svchost.exe_DPS` crash (`c0000005` in ntdll, 00:11:11.360Z) before the
  bugcheck and `svchost.exe_UserManager` crash (`c0000005` in usermgr.dll,
  00:29:57.527Z) after reboot; the second logon hung on "Welcome"
  (`2026-12-31-25h2-shell-run9-welcome-stuck.png`). No ShellHost/Explorer
  Application Error 1000 was logged before the bugcheck in run9, but no
  taskbar/desktop was produced either.

### 7. What is proven and what is not

Proven:
- Administrator has no per-user AppX registrations in the pristine run3 state;
  ShellHost and Explorer fail-fast on missing XAML/taskbar package dependencies.
- Per-user registration for Administrator **can** be triggered by an app
  dependency (Task Manager → `Microsoft.UI.Xaml.CBS`) and is recorded in
  StateRepository, but takes ~4 min per package under the StateRepository
  approval hang.
- The shell/Userinit registry injection attempts did not execute a script in
  this guest; the only observed registration trigger was launching a
  package-dependent app (Task Manager).
- Registering only `Microsoft.UI.Xaml.CBS` (+ `AugLoop.CBS`) did not produce a
  usable shell in run7/run8/run9; Explorer still crashed in run7 and run9 hit a
  separate `0xEF` critical-process bugcheck before desktop verification.

Not proven / still open:
- Whether registering `MicrosoftWindows.Client.Core`,
  `MicrosoftWindows.Client.CBS`, `ShellExperienceHost`,
  `StartMenuExperienceHost` (and possibly restoring stripped AIX) for
  Administrator makes taskbar/Start/Win+R work. This was not boot-tested
  successfully.
- Why `svchost.exe_DPS` / `UserManager` crash (`c0000005`) in run9; likely a
  separate nano11/25H2 image or emulation issue, but not diagnosed.
- A reliable non-GUI execution vector inside the Administrator session; the
  GUI Task Manager "Run new task" route was not completed before run9's
  bugcheck. The non-stripped 25H2 media path remains the honest fallback.

## Evidence files

- `2026-12-31-25h2-shell-phase3-findings.md` (this file)
- `2026-12-31-25h2-shell-wer.txt`
- `2026-12-31-25h2-shell-srd-queries.txt`
- `2026-12-31-25h2-shell-events.txt`
- `2026-12-31-25h2-shell-minidump.txt`
- `2026-12-31-25h2-shell-run4-dialog.png` (ShellHost system-error dialog + Task Manager, run4)
- `2026-12-31-25h2-shell-run4-taskmgr.png` (Task Manager process list, run4)
- `2026-12-31-25h2-shell-run7-black-cursor.png` (black desktop + cursor, run7)
- `2026-12-31-25h2-shell-run9-welcome-stuck.png` (stuck "Welcome" after 0xEF reboot, run9)
