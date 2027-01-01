# Windows 11 25H2/24H2 Phase 6 — 12 pre-register failures, slow pre-registration, and fix tests

Date: 2027-01-01. Status: **0x80070002 failures diagnosed as SystemApps-not-in-WindowsApps
(pre-register mismatch, not missing payload/framework); pre-registration is slow due to
StateRepository/camsvc service timeouts (minutes per package), not permanently stuck;
ServicesPipeTimeout=300000 did not remove StateRepository 7022; hybrid OOBE started
msoobe/“Just a moment...” but never reached OOBE UI or created a user. No taskbar/Start
success is claimed.**

## 1. The 12 0x80070002 failures

All 12 are `Windows\SystemApps` packages, not `Program Files\WindowsApps` packages:
CloudExperienceHost, BioEnrollment, AAD.BrokerPlugin, OOBENetworkConnectionFlow,
OOBENetworkCaptivePortal, UndockedDevKit, Microsoft.UI.Xaml.CBS, MicrosoftWindows.Client.Core,
MicrosoftWindows.Client.CBS, Microsoft.Windows.StartMenuExperienceHost,
Microsoft.Windows.ShellExperienceHost, windows.immersivecontrolpanel.

- On **win24-fresh** (24H2): `idb-ntfs --find` for these 12 families under
  `/Program Files/WindowsApps/.../AppxManifest.xml` returns **nothing**; their complete payloads
  exist under `/Windows/SystemApps/...` (e.g. `Microsoft.UI.Xaml.CBS_8wekyb3d8bbwe` has
  AppxManifest.xml 22501 B, AppxBlockMap.xml 29321 B, AppxSignature.p7x 12205 B,
  resources.pri 2124600 B, Microsoft.UI.Xaml.dll 6089760 B; ShellExperienceHost's directory is
  `ShellExperienceHost_cw5n1h2txyewy`). `install24.wim` image 1 contains these complete
  SystemApps trees (wimlib dir verified for UI.Xaml.CBS, ShellExperienceHost, Client.Core,
  Client.CBS, StartMenuExperienceHost). nano11's `win25-fresh` also has the manifests under
  Windows\SystemApps (ShellExperienceHost/immersive dir naming as above); the stripped package
  is `MicrosoftWindows.Client.AIX` (not in this 12-package list).
- The 12 fail **fast once**: AppXDeploymentServer Operational shows event 633
  (Options=0x10000000) then event 635 Flags=0 HResult=0x80070002 within ~0.1–1 s; no
  607/854/400/613, and each appears exactly once in `setupact.log` (25H2 06:21:24–31Z;
  24H2 09:23:39–51Z). They are not retried.
- Frameworks are not missing/failed first: VCLibs.140.00 / UWPDesktop / UI.Xaml.2.8 / .NET Native
  are WindowsApps packages and pre-register successfully later (25H2 06:35–06:47Z; 24H2
  09:34–09:46Z). The same 12 SystemApps fail identically on non-stripped 24H2. The missing path is
  the staged package location under `Program Files\WindowsApps` (no appxalluserstore staged key
  for SystemApps); SystemApps are expected to register per-user at OOBE/first logon from
  `Windows\SystemApps`. This is **not** the root blocker.

## 2. Why pre-registration is slow

- On 24H2 each successful pre-registration aligns with a DCOM **10010**
  `Windows.Internal.CapabilityAccess.Management.CapabilityProvisioning` timeout ~2–3 min earlier:
  09:33:29→09:34:02, 09:36:47→09:37:21, 09:39:55→09:40:20, 09:42:53→09:43:29,
  09:46:08→09:46:33, 09:51:06→09:51:48, 09:54:51→09:56:13. The class is in
  `CapabilityAccessManager.dll` (camsvc: `svchost -k osprivacy -p`).
- State Repository Service timed out/hung: 24H2 SCM 7009 30 s at 08:51:09Z, 7000 at 08:51:11Z,
  7022 at 09:07:58Z, AppXSVC 7001 dependency failure 09:08:13Z; AppXDeployment Operational
  event 302 `appxsvc 0x800705b4` at 09:14:46Z. 25H2 had SCM 7009 45 s 05:38:54Z, 7000,
  camsvc 7001 at 05:39:01Z, 7022 05:58:39Z, AppXSVC 7001 05:58:54Z, 7044 06:05:13Z.
  camsvc is Start=2 in 25H2 and depends on staterepository + CoreMessagingRegistrar; Start=3 in
  24H2.
- Not a deadlock: one package completes every ~2–7 min. Estimate: 25H2 64 packages (12 fast
  fails → ~52 slow) ≈ 3–6 h; 24H2 102 packages (→ ~90 slow) ≈ 6–9 h. The 12 failures are not
  retried.

## 3. Fix tests (boot-tested)

### 3a. ServicesPipeTimeout=300000 on fresh 25H2 (`win25-fresh2`)

Fresh disk preloaded from `ltsc-25h2.img` + chunk0; SYSTEM patched offline
(`ControlSet001\Control\ServicesPipeTimeout=300000`, same 9175040 B, sha256 `4fd22e3a…82a3f5`,
read-back verified). Boot reached Starting services (+2882 s), Getting devices ready (+3496 s),
Getting ready (+4700 s); stopped +5679 s still in staging before “Got 64 packages to
pre-register”. System.evtx still shows **State Repository Service 7044 11:39:12Z → 7022
11:40:12Z, camsvc 7001 11:40:12Z, AppXSVC 7001 11:40:24/11:43:39/12:03:53Z**, plus DCOM
StateRepository.User timeouts. So ServicesPipeTimeout did not eliminate the StateRepository /
camsvc failures; pre-registration speed with it remains untested (stopped before that phase).

### 3b. Hybrid OOBE on `win25-fresh2` (partial specialize → skip pre-register → OOBE)

After 3a, SAM was already initialized to 65536 B with built-in accounts. Patched SYSTEM offline:
`SystemSetupInProgress=0`, `ChildCompletion\setup.exe=3`, `oobe.exe=3`, keeping
`OOBEInProgress=1`, `SetupType=2`, `CmdLine=oobe\windeploy.exe` (same 9699328 B, sha256
`3ee9ac87…28bab5`). Boot (12:15:27–12:57:56Z): at ~+1200 s `msoobe.exe` PID 1172, `oobeldr.exe`,
`windeploy.exe`, `FirstLogonAnim` run; screen shows **“Just a moment...”**
(`2027-01-01-25h2-p6-hybrid-oobe-just-a-moment.png`). UnattendGC/setupact.log:
“Running OOBE wizard...” 12:31:00; pages created; “SETACTIVE: wizard page for page End”
12:35:13; “Running utilman.exe” 12:35:41. UnattendGC/setuperr.log: msoobe WaitForService
failures for netprofm (12:27:58) and Schedule (12:30:17/12:31:00), all 0x8007041D. Screen
stayed on “Just a moment...” for 40+ min; **no OOBE page appeared**. SAM still has only built-in
accounts (no defaultuser0/new user); no profile dirs; no explorer/ShellHost/userinit.
System.evtx: 12:38:40 7044 State Repository Service, 12:38:46 7022 State Repository Service,
12:38:46 7001 camsvc | State Repository Service, 12:39:07 7001 AppXSVC | State Repository
Service; WER 1001 ServiceHang StateRepository 12:39:07.

## Honest conclusion

- The 12 0x80070002 failures are benign SystemApps pre-register mismatches (payloads exist in
  Windows\SystemApps; not in WindowsApps; same on non-stripped 24H2; fail fast, not retried).
- The real blockers are the StateRepository service hang (SCM 7009/7022) and resulting
  camsvc/AppX service failures, which cause per-package multi-minute timeouts during
  pre-registration, plus OOBE UI not rendering/creating a user even when msoobe starts.
- ServicesPipeTimeout=300000 did not fix StateRepository 7022/camsvc 7001. No OOBE session,
  desktop, taskbar, or Start was reached; **no taskbar/Start success is claimed**.

Evidence: `results/2027-01-01-25h2-p6-preregister-analysis.txt`,
`results/2027-01-01-25h2-p6-services-timeout-findings.txt`,
`results/2027-01-01-25h2-p6-services-timeout-run.txt`,
`results/2027-01-01-25h2-p6-hybrid-findings.txt`,
`results/2027-01-01-25h2-p6-hybrid-unattendgc-setupact.log`,
`results/2027-01-01-25h2-p6-hybrid-unattendgc-setuperr.log`,
`results/2027-01-01-25h2-p6-hybrid-oobe-just-a-moment.png`.
