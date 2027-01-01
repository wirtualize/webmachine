# Windows 11 25H2 nano11 Phase 5 — fresh-disk setup/specialize (no ChildCompletion bypass) and non-stripped 24H2

Date: 2027-01-01. Status: **fresh-disk setup now initializes SAM and reaches "Getting ready", but
stalls in AppX package pre-registration (minutes per package); non-stripped 24H2 reaches the same
stage with the same 12 SystemApps 0x80070002 failures. No OOBE session/desktop/taskbar/Start
was reached on either image.**

## Step 1 — fresh 25H2 (`win25-fresh`)

- Preloaded `/home/agent/.t3/tmp/win24/ltsc-25h2.img` at chunk 1 as new disk **`win25-fresh`**
  (`--size 12288 --at-chunk 1`), patched chunk 0 with `chunk0.bin`. `win25-v2` and `win25-oobe`
  were left untouched.
- Offline state verified on the host image: `Setup\SystemSetupInProgress=1`,
  `OOBEInProgress=1`, `SetupType=1`, `SetupPhase=4`, `CmdLine=oobe\windeploy.exe`;
  **no** `ChildCompletion` key and **no** `SkipMachineOOBE`/`SkipUserOOBE` values;
  `SAM` 8192 bytes with empty root. No offline edit was needed.
- Boot (`--minutes 150`, mouse-delta keep-alive, no key injection):
  logo+spinner to ~+1080 s; at ~+1269 s **`lsass.exe` is running** (SAM initialized; no
  `0xC00002E3`); ~+1703 s `windeploy.exe` + `Setup.exe` PID 1200; ~+3123 s "Starting services";
  ~+3665 s `drvinst.exe` and "Getting devices ready"; ~+4231 s "Getting devices ready 66%";
  ~+4772 s **"Getting ready"**; still "Getting ready" when stopped at +8114 s (run window 150 min).
- Disk state after stop:
  - `SAM` is now **65536 bytes** with built-in accounts (`000001F4` Administrator, `000001F5` Guest,
    `000001F7` DefaultAccount, `000001F8` WDAGUtilityAccount, `Names`); no user profiles.
  - `SYSTEM`: `SetupType=2`, `SystemSetupInProgress=1`, `OOBEInProgress=1`,
    `ChildCompletion\setup.exe=1`.
  - `setupact.log` (389061 B; `setuperr.log` 0 B): `Callback_Specialize` ran;
    `AppxSysprepSpecializeOnline` at 06:14:00Z **"Got 64 packages to pre-register"**.
  - **06:21:24–31Z: 12 packages fail pre-register with `0x80070002`**:
    `Microsoft.Windows.CloudExperienceHost`, `Microsoft.BioEnrollment`,
    `Microsoft.AAD.BrokerPlugin`, `Microsoft.Windows.OOBENetworkConnectionFlow`,
    `Microsoft.Windows.OOBENetworkCaptivePortal`, `MicrosoftWindows.UndockedDevKit`,
    `Microsoft.UI.Xaml.CBS`, `MicrosoftWindows.Client.Core`, `MicrosoftWindows.Client.CBS`,
    `Microsoft.Windows.StartMenuExperienceHost`, `Microsoft.Windows.ShellExperienceHost`,
    `windows.immersivecontrolpanel` — the exact XAML/taskbar/Start packages from Phase 3.
  - Successful pre-registrations are slow (~minutes each): 06:35:17 WindowsAppRuntime.1.5,
    06:42:11 VCLibs.140.00, 06:44:40 VCLibs.140.00.UWPDesktop, 06:47:04 UI.Xaml.2.8,
    DesktopAppInstaller in progress at stop. AppXDeploymentServer events 633/607/854/8100/8105/
    8101/617/400/635 show ~2.4–7 min per successful package; failed packages get 633→635
    `0x80070002` in ~1 s.
  - `StateRepository-Machine.srd` created: **6 packages, all user 1 SYSTEM**; no user 2/profile.
- Evidence: `2027-01-01-25h2-fresh-run1-findings.txt`, `...-setupact.log`, `...-log.txt`,
  `...-getting-devices-66.png`, `...-getting-ready.png`.

## Step 2 — fresh non-stripped 24H2 (`win24-fresh`)

- Built host image `/home/agent/.t3/tmp/win24/ltsc-24h2.img`: copied `ltsc-25h2.img` (keeping
  LTSC VBR/`bootmgr`/BCD/MFT), mounted via ntfs-3g, applied `install24.wim` image 1
  ("Windows 11 Home") with `wimlib-imagex apply`, unmounted. Offline state verified:
  `SystemSetupInProgress=1`, `OOBEInProgress=1`, `SetupType=1`, `CmdLine=oobe\windeploy.exe`,
  no ChildCompletion/Skip keys, SAM 8192 empty root. Preloaded as **`win24-fresh`** (11790 chunks),
  patched chunk 0.
- Boot (`--minutes 150`, same q35/2 vCPU/2048 MiB/no-HPET flags):
  ~+1412 s black+spinner; ~+2136 s logo+spinner; ~+3773 s "Starting services";
  ~+4880 s **"Getting devices ready 100%"**; ~+5422 s **"Getting ready"**; still "Getting ready"
  at run end +9015 s. No BSOD/reset; no OOBE UI, no user profile, no desktop/taskbar/Start.
- `setupact.log` (645918 B; `setuperr.log` 142 B with one non-fatal SPPNP
  `Failed to ensure system services have been started. Err = 0x4005[gle=0xb7]` at 08:45:44):
  - `Callback_Specialize` Enter 08:03:57, state [4] 08:11:04; SAM initialized to 65536 bytes
    with the built-in accounts.
  - `AppxSysprepSpecializeOnline`; 09:19:05 **"Got 102 packages to pre-register"**.
  - 09:23:39–51Z: **the same 12 SystemApps packages fail with `0x80070002`** (same list as
    nano11 25H2), so this is **not** nano11 stripping.
  - By 09:56:13 only **7 packages** pre-registered successfully (~2–5 min each:
    VCLibs.UWPDesktop, UI.Xaml.2.8, .NET Native Runtime/Framework, VCLibs.140.00, Clipchamp,
    ApplicationCompatibilityEnhancements); 102 packages at this rate need hours.
  - `StateRepository-Machine.srd`: **13 packages, all user 1 SYSTEM**; no user 2/profile.
  - `SYSTEM`: `SetupType=2`, `SystemSetupInProgress=1`, `OOBEInProgress=1`,
    `ChildCompletion\setup.exe=1`.
- Evidence: `2027-01-01-24h2-fresh-run1-findings.txt`, `...-setupact.log`, `...-setuperr.log`,
  `...-log.txt`, `...-getting-devices-100.png`, `...-getting-ready.png`.

## Honest conclusion

- Removing the ChildCompletion bypass lets `setup.exe` specialize run, initializes SAM, and
  advances both images to "Getting ready" / AppxSysprepSpecializeOnline. The previous Phase 4
  `STATUS_SAM_INIT_FAILURE` is fixed by letting specialize run.
- The practical blocker now is the very slow per-package AppX pre-registration in this emulated
  environment (~minutes/package; 102 packages on 24H2, 64 on nano11) and the 12 SystemApps
  `0x80070002` pre-register failures (including all XAML/taskbar/Start packages), which occur on
  **both** nano11 25H2 and non-stripped 24H2.
- No OOBE UI, user profile, desktop, taskbar, or Start was reached; **no taskbar/Start success is
  claimed**. Next: let setup continue for hours (or find why SystemApps pre-registration returns
  0x80070002 and why StateRepository/AppX deployment is ~minutes per package), then test OOBE
  account creation and per-user AppX/taskbar.
