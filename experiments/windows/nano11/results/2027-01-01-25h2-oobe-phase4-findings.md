# Windows 11 25H2 nano11 Phase 4 — fresh-disk OOBE test of the A2 fix (2027-01-01)

Status: **A2's `SystemSetupInProgress=0` edit boot-tested on a fresh host-applied 25H2 disk; OOBE is still blocked, now by an empty SAM hive. No taskbar/Start fix boot-tested.**

## Setup (fresh disk, win25-v2 untouched/read-only)

- Host image: `/home/agent/.t3/tmp/win24/ltsc-25h2.img` (12 GiB bare NTFS; 25H2 nano11 applied over the LTSC boot volume).
- Preloaded at chunk 1 as **`win25-oobe`** (`preload-disk.mjs --size 12288 --at-chunk 1`), MBR `chunk0.bin` written to chunk 0.
- Offline SYSTEM hive edit (hivex, read-back verified):
  - `Setup\SystemSetupInProgress = 0` (REG_DWORD)
  - `Setup\Status\ChildCompletion\setup.exe = 3`, `oobe.exe = 3` (key created, REG_DWORD)
  - kept `OOBEInProgress=1`, `SetupType=1`, `SetupPhase=4`, `CmdLine=oobe\windeploy.exe`
  - SYSTEM sha256 `43a02396…6029051`
- Boot: `run-fat.mjs --no-media --bios --machine q35 --cpus 2 --mem 2048 --disk 12289 --diskname win25-oobe --port 4310 --minutes 120 --interval 30 --parallel --bare-metal --no-hpet --cdp 9333`; mouse-delta keep-alive every 90 s.

## Result: run1 — A2 fix alone → STATUS_SAM_INIT_FAILURE

- Boot logo+spinner to ~+1080 s; black+spinner; at **~+1281 s** BSOD:
  **`Stop code: 0xC00002E3` (`STATUS_SAM_INIT_FAILURE`)**; guest reset via port `0xcf9` at 01:24:35.353Z; the next boot hit the same BSOD again at ~01:29:27Z. Screenshot: `2027-01-01-25h2-oobe-fresh-run1-bsod-sam-init-failure.png`; log: `...-run1-log.txt`.
- Disk after run1: `\Windows\System32\config\SAM` is **8192 bytes, mtime 2024-04-01, root key has no subkeys/values** (empty); `SAM.LOG1` still the base 8192 bytes; no user profile dirs (`/Users` only Default/Public); Panther only `setup.etl`; no `StateRepository-Machine.srd` yet.
- Root cause of the empty SAM: the nano11 `install.esd` image's SAM hive is also an 8192-byte empty root, and **`install24.wim`'s SAM hive is identical (8192-byte empty root)**. The image expects `setup.exe` specialize to initialize SAM; the `ChildCompletion\setup.exe=3` bypass skips that specialize, so OOBE's first SAM operation fails. A2's `SystemSetupInProgress=0` gate fix is necessary but not sufficient on a host-applied image.

## Variant runs 2–4 — borrowing win25-v2's populated SAM is not enough

- **run2** (`win25-oobe2`): copied win25-v2 SAM (65536 B) + SECURITY (32768 B) via ntfs-3g, but not win25-v2's `SAM.LOG1`/`SECURITY.LOG1` (65536 B each). Boot reached the same ~+1282 s point and BSOD'd with **`BAD_SYSTEM_CONFIG_INFO` (0x74)**; screenshot `...-run2-bsod-bad-config.png`.
- **run3** (`win25-oobe3`): also copied win25-v2 `SAM.LOG1`/`SECURITY.LOG1`. No BSOD, but boot hung on black+spinner; at **+32 min** only 8 live processes (`System`, `Registry`, `smss`, `csrss`×2, `wininit`, `winlogon`, `services`), **no LSASS**, no userinit/explorer. Evidence: `...-run3-log.txt`, `...-run3-stuck.txt`.
- **run4** (`win25-oobe4`): copied win25-v2's LSA boot key into base SYSTEM (`ControlSet001\Control\Lsa\{JD\Lookup, Skew1\SkewMatrix, GBG\GrafBlumGroup, Data\Pattern}`; 274-byte diff; SYSTEM sha256 `6455ea7d…857705cf`). Still hung at 8 processes / no LSASS at ~+23 min (`...-run4-log.txt`, `...-run4-stuck.txt`). So borrowing SAM/SECURITY requires more than the LSA boot key (likely the full matching SYSTEM/SOFTWARE config, or a real specialize run).

## Step 3 attempt on win25-v2 (run14)

Booted `win25-v2` (default Shell/Userinit; Administrator already has XAML.CBS + AugLoop.CBS registered). Lock screen +613 s, Administrator Welcome +663 s, but Welcome hung until ~+1595 s; then a black desktop+cursor (lit 786379, colours 2). `Ctrl+Shift+Esc` launched `Taskmgr.exe` PID 1804, but the screen never painted Task Manager or a dialog (no `ShellHost.exe` process); blind `Alt+F`/`Enter` Run-new-task and `Win+R` + typed PowerShell attempts launched no `powershell.exe`/`cmd.exe`. No Client.Core/Client.CBS/ShellExperienceHost/StartMenuExperienceHost registration was performed. Evidence: `...-v2-run14-log.txt`, `...-v2-run14-state.txt`, `2027-01-01-25h2-v2-welcome-stuck-black-desktop.png`.

## Step 4 static evaluation of non-stripped 24H2 media

`/home/agent/.t3/tmp/install24.wim` image 1 is Windows 11 Home 24H2; its `Windows/System32/config/SAM` is the same 8192-byte empty hive as nano11's, so a host-applied 24H2 disk with the ChildCompletion bypass would hit the same SAM initialization gate. 24H2 was **not booted** in this phase; no 24H2 boot claim is made. Any 24H2 evaluation must either let `setup.exe` specialize run to initialize SAM or initialize SAM consistently, in addition to the HPET fix.

## Honest conclusion

- The A2 `SystemSetupInProgress=0` fix removes the ProfSvc `ERROR_NOT_READY` gate, but on a fresh host-applied image the ChildCompletion bypass also skips the specialize pass that creates a valid SAM database; OOBE then fails with `STATUS_SAM_INIT_FAILURE` (or `BAD_SYSTEM_CONFIG_INFO`/hang when borrowing another disk's SAM/SECURITY).
- No user session with OOBE-created AppX packages was reached; **no taskbar/Start/Win+R fix is claimed**.
- Next honest steps: (a) boot a fresh 25H2/24H2 disk without the ChildCompletion setup.exe bypass so specialize initializes SAM (and keep `SystemSetupInProgress=0` only if needed), or (b) build a fully consistent SYSTEM+SOFTWARE+SAM+SECURITY config clone with OOBE re-enabled, then check per-user AppX/taskbar; or (c) get a working Administrator command vector on a stable disk to run the package registration script.

## Evidence files

- `2027-01-01-25h2-oobe-fresh-run1-bsod-sam-init-failure.png`, `...-run1-log.txt`
- `2027-01-01-25h2-oobe-fresh-run2-bsod-bad-config.png`, `...-run2-log.txt`
- `2027-01-01-25h2-oobe-fresh-run3-log.txt`, `...-run3-stuck.txt`
- `2027-01-01-25h2-oobe-fresh-run4-log.txt`, `...-run4-stuck.txt`
- `2027-01-01-25h2-oobe-fresh-sam-evidence.txt`
- `2027-01-01-25h2-v2-run14-log.txt`, `...-v2-run14-state.txt`, `2027-01-01-25h2-v2-welcome-stuck-black-desktop.png`
