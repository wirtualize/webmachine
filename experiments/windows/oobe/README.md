# Completing OOBE on the installed Windows 10 LTSC guest

The installed Windows 10 Enterprise LTSC 2021 disk (`/home/agent/wm-profiles/win-final`,
5.1 GiB, outside git) booted, had a working Intel e1000 and internet, but OOBE
looped: region → *Why did my PC restart?* → *Just a moment…* → region, with
`[msoobe.exe] COMMIT: failed for plugin LocalUser Plugin with hr=0x800700490`
and `StartService for appxsvc failed [0x8007042C]` in
`C:\Windows\Panther\UnattendGC\setuperr.log`.

**Result (2026-11-30 00:08Z): a Windows desktop for a local account exists.**
The same installed disk was booted HD-first with a tool CD, the OOBE console
created local administrator `wm` and wrote the OOBE-skip registry, one more OOBE
update pass completed, and the machine showed a sign-in screen with `wm`.
Signing in with the `wm` password produced a real Explorer desktop. In a `wm`
console:

```
C:\Windows\system32>whoami
desktop-8ao4eh5\wm
C:\Windows\system32>ver
Microsoft Windows [Version 10.0.19044.3324]
C:\Windows\system32>hostname
DESKTOP-8AO4EH5
C:\Windows\system32>ipconfig | findstr /i "adapter IPv4 Gateway"
Ethernet adapter Ethernet:
   IPv4 Address. . . . . . . . . . . : 192.168.86.100
   Default Gateway . . . . . . . . . : 192.168.86.1
C:\Windows\system32>tasklist | findstr explorer.exe
explorer.exe   3872 Console    105,908 K
C:\Windows\system32>curl -s -m 20 http://example.com | findstr /i title
<title>Example Domain</title>
```

`query session` (from the elevated `after.cmd` report) shows
`>console  wm  1  Active`, and `tasklist` shows `explorer.exe`, `dwm.exe`,
`sihost.exe` and `ctfmon.exe` running as `DESKTOP-8AO4EH5\wm`. No activation
is claimed.

Measured details, the full timeline and the probe configuration:
[`results/2026-11-30T00-08-00Z-win-oobe-desktop.json`](results/2026-11-30T00-08-00Z-win-oobe-desktop.json).
Selected screenshots are in `results/`; the raw text uploads are in
`results/evidence/`.

## What is in this directory

| File | Purpose |
| --- | --- |
| `skip.cmd` | create `wm` (`Wm2026Lab#`, Administrators) and write the OOBE-skip registry: `HKLM\SYSTEM\Setup` `SetupType=0`, `SystemSetupInProgress=0`, `OOBEInProgress=0`, delete `CmdLine`, `Status\ChildCompletion\setup.exe=3`, `GeneralizationState=7`; `OOBE\SkipMachineOOBE=1`, `SkipUserOOBE=1`; Winlogon autologon and a `RunOnce` evidence task |
| `diag.cmd` | pre-reboot evidence (`ver`, `whoami`, `net user wm`, `ipconfig /all`, `getmac`, Setup/OOBE registry, `pnputil /enum-drivers`, `C:\Users`, `setuperr.log`), written to `C:\wm-diag.txt` and POSTed to the host collector |
| `after.cmd` | first-logon evidence (`whoami`, `ver`, `query session`, `tasklist /v`, `C:\Users`, `ipconfig`, registry, `setuperr.log`), uploaded the same way |
| `unattend-oobe.xml` | an `oobeSystem` answer file with `<LocalAccounts>` (admin `wm`), hidden OOBE pages, `ProtectYourPC=3` and `<AutoLogon>`; the fallback for `sysprep /oobe /reboot /unattend:C:\unattend-oobe.xml` — **not needed and not used** in the measured run |
| `build-oobe-iso.py` | build the tool CD: the three scripts, `oobe.xml` and the pinned e1000 driver package, as ISO9660 level 2 + Joliet 3 (CRLF staging for the `.cmd` files) |
| `collect.mjs` | 30-line host collector for the guest's `curl --data-binary @file POST /upload/<name>`; writes bodies under `/tmp/opencode/wm-uploads` and nothing else |
| `results/` | screenshots and the measured result JSON |

The CD is gitignored (`experiments/windows/oobe/*.iso`): it contains the
Intel/Microsoft driver binaries. Build it with:

```sh
node experiments/windows/driver/fetch-driver.mjs
/tmp/opencode/isoenv/bin/python experiments/windows/oobe/build-oobe-iso.py \
  experiments/windows/driver/.cache/e1000-vista-x64 \
  experiments/windows/oobe/wm-oobe.iso
```

Measured: 661,504 bytes, SHA-256 `0a736aa0…`, volume label `WMOOBE`, 11 files.

## Run configuration

| Field | Value |
| --- | --- |
| Page | `http://127.0.0.1:4190/windows.html?machine=q35&disk=40960&mem=2048&iso=/wm-oobe.iso&diskname=win-final-40g&net=wisp&wisp=wisp%3A%2F%2F127.0.0.1%3A6102%2F&boot=hd` |
| Machine | v64 pinned build, q35 + AHCI, 1 CPU, 2048 MiB, 1024×768 |
| Disk | the existing 40 GiB `IdbDisk` (`win-final-40g`), 5.1 GiB of blobs |
| Browser profile | `/home/agent/wm-profiles/win-final` (its IndexedDB origin is `http://127.0.0.1:4190`, so the dev server must listen on **4190**) |
| Network | `e1000` + `wisp://127.0.0.1:6102/`; the driver store from the earlier NIC run persisted, so `pnputil` was not needed again |
| Storage | `persisted()` true for the whole run (`storage-keeper.mjs`); quota 10.7–16.1 GB |
| Host free space | 6.3 GB at the start, never below 6.2 GB |

Port 4190 is the profile's existing IndexedDB origin, not a new isolated port.
A fresh port would create an empty disk. The Chromium profile is opened by one
browser only.

## How the run went

1. **Boot to OOBE**: page open → OOBE region page in **17 min**.
2. **Console**: `Shift+F10` did not open the console until the guest screen had
   been clicked once (the page's PS/2 keyboard needs the screen to have focus).
   `dir D:` then lists the `WMOOBE` CD.
3. **Pre-state** (`D:\diag.cmd`): `10.0.19044.3324`, `nt authority\system`, no
   `wm`, `CmdLine=oobe\windeploy.exe`, `OOBEInProgress=1`, `SetupType=2`,
   `SetupPhase=4`, and the `LocalUser`/`appxsvc` errors. The NIC was already up
   at `192.168.86.100/24`.
4. **Account and skip** (`D:\skip.cmd`): `wm` created, `*Administrators *Users`,
   all 12 registry writes succeeded, and the second `D:\diag.cmd` upload shows
   `SetupType=0`, `OOBEInProgress=0`, `ChildCompletion\setup.exe=3`,
   `SkipMachineOOBE=1`, `SkipUserOOBE=1`.
5. **Reboot** `shutdown /r /t 0 /f`.
6. **OOBE still ran once**: *Just a moment…* → *Windows stays up to date…* →
   *Making sure everything is ready to go* → **Almost there** (about 30 min).
   This is the page that previously returned to the region screen; this time it
   completed and left an Explorer desktop on the OOBE account.
7. **Sign out / sign in**: Ctrl+Alt+Del → Sign out → lock screen → the sign-in
   tiles list **wm** and **Administrator**. The `wm` password produced
   *Welcome* and, after the first-logon profile work (~12 min), the wm desktop.
8. **Proof**: Task Manager → File → Run new task → `cmd` (the stripped image's
   Start menu does not open), then `whoami`, `ver`, `hostname`, `ipconfig`,
   `dir C:\Users`, `tasklist | findstr explorer.exe` and
   `curl http://example.com`. `D:\after.cmd` ran elevated via `HKLM\RunOnce`
   and uploaded an 11 KB session report.

## Gotchas worth keeping

- **The Wisp relay blocks private IPs by default** (`allow_private_ips: false`),
  so the guest's `curl http://192.168.0.156:8099/...` connected and then got an
  empty reply. Start the relay with
  `-O '{"allow_private_ips":true}'` only when you need host uploads; the e1000
  reconnects 10 s after a relay restart.
- **Input latency is minutes** while OOBE/Windows Update hammer the sparse disk
  at 100% guest CPU. A key or click can take 1–3 minutes to act; screenshots
  taken too early look like the input was lost.
- The emulated PS/2 pointer is **relative**: a `ctl.mjs click x y` moves the
  guest pointer by the page-space delta, so absolute clicks are unreliable.
  Keyboard navigation (Tab/Space/Enter/Alt+F/Alt+Tab) works and is what the
  run used.
- `C:\` root is not writable by the non-elevated `wm` token; the evidence
  scripts belong in `HKLM\RunOnce` / an elevated console, not a plain `wm`
  prompt.
- Two copies of `after.cmd` writing `C:\wm-after.txt` race: the non-elevated
  copy's `curl` can upload the elevated copy's half-written file. The uploaded
  report is therefore 57 lines, cut inside `tasklist`; the process/session
  facts are visible in it and in the screenshots.

## Honest limits

- The registry skip did **not** suppress the post-reboot OOBE pass; it ran again
  and completed. Whether pre-creating `wm` is what let the `LocalUser` plugin
  finish is not established — this run measures the outcome, not the mechanism.
- The first desktop belonged to the OOBE account; the wm logon is the one
  claimed, and it was made at the sign-in screen.
- The image is stripped: no Start menu/search, no activation check, no Windows
  Update completion, no reboot-after-logon or shutdown test.
- Everything is one emulated vCPU with 2 GiB; none of the timings are a
  performance claim.
