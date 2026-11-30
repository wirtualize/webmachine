# Intel e1000 driver media for the installed Windows guest

The v64 lab now attaches a real Intel 82540EM (`e1000`, `PCI\VEN_8086&DEV_100E`)
NIC through the Wisp relay, but the installed Windows 10 Enterprise LTSC 2021
image (`/home/agent/wm-profiles/win-final`, built from tiny10) ships **no e1000
driver package**. Windows enumerates the card as "Ethernet Controller" and
`ipconfig` shows no adapter, so OOBE's network/update path cannot proceed.

This directory holds the reproducible driver fetch, the CD builder and the
measured result of installing that driver during OOBE.

## Driver source and pin

Microsoft Update Catalog is the only reputable source that still publishes an
x64 package for this device. It is Intel's PRO/1000 package for Windows Vista /
Server 2008 x64 (driver 8.3.15.0, 2008-09-23); its INF targets
`NTamd64.6.0`/`NTamd64.6.0.1`, which Windows 10 resolves to the 6.0 install
section. No Windows 10/11-labelled package for `DEV_100E` exists in the
catalog: the device is PCI/PCI-X and Intel stopped shipping Windows drivers for
it after the Vista era.

| Field | Value |
| --- | --- |
| Catalog entry | Intel - Network - Intel(R) PRO/1000 MT Desktop Adapter |
| Update ID | `058ba7a4-06f4-472e-ae13-7c680a404649` |
| CAB URL | `https://catalog.s.download.windowsupdate.com/msdownload/update/driver/drvs/2008/10/20215118_8bae4ec2a82eafff6358033d45f92fefb5401849.cab` |
| CAB size / SHA-256 | 144,410 bytes / `8b3756d591b114bc712f89457bf0f09e27804c84eb382706983170473424d0a8` |
| Driver | `e1g6032e.inf`, `E1G6032E.sys`, `e1g6032e.cat`, `e1000msg.dll`, `NicInstG.dll`, `NicCo26.dll` |
| Driver version | 8.3.15.0 (09/23/2008), WHQL catalog `e1g6032e.cat` |
| Hardware ID | `PCI\VEN_8086&DEV_100E&SUBSYS_001E8086` (plus 100E subsystem variants) |

The catalog page is
`https://www.catalog.update.microsoft.com/Search.aspx?q=Intel%20PRO%2F1000%20MT`.
`fetch-driver.mjs` re-checks the CAB digest before extraction and asserts the INF
lists `DEV_100E` and names its catalog. The extracted driver and the CD are
**not committed** (Intel/Microsoft binaries).

## Fetch and build

`fetch-driver.mjs` uses a system `7z`/`7zz` when present; otherwise it downloads
the pinned 7-Zip 26.06 Linux build
(`2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e`) into the
gitignored cache and checks that digest. The ISO is built with pycdlib, the same
dependency as `../media/build-readable-iso.py`.

```sh
node experiments/windows/driver/fetch-driver.mjs

/tmp/opencode/isoenv/bin/python experiments/windows/driver/build-driver-iso.py \
  experiments/windows/driver/.cache/e1000-vista-x64 \
  experiments/windows/driver/e1000-driver.iso
sha256sum experiments/windows/driver/e1000-driver.iso   # see below
```

Measured locally (2026-11-29):

```
e1000-driver.iso  651,264 bytes
sha256 6d6314821e44c6db8ffa556ca8a325fc05d8ed9300e3a68fdbdab777dc947e0c
files: e1g6032e.inf, E1G6032E.sys, e1g6032e.cat, e1000msg.dll,
       NicInstG.dll, NicCo26.dll, e1g6032e.din
```

The ISO is ISO9660 level 2 + Joliet, volume label `E1000DRV`, so Windows mounts
it as a normal data CD and `pnputil` can read the INF.

## Boot the installed system with the driver CD attached

The SDK's `V64BootSpec.bootOrder` (`?boot=hd` in `/windows.html`) boots the
installed disk while the ISO stays attached as the CD. `?iso=none` attaches no
CD at all and skips the ISO probe.

```sh
pnpm --filter @wirtualize/webmachine-web dev --host 127.0.0.1 --port 4190 --strictPort
./node_modules/.bin/wisp-js-server -P 6102 -L NONE
cp experiments/windows/driver/e1000-driver.iso apps/web/public/e1000-driver.iso

WM_CDP_PORT=9334 WM_PROFILE=/home/agent/wm-profiles/win-final \
  agent-run node experiments/windows/unattended/browser.mjs
WM_CDP_PORT=9334 WM_ORIGIN=http://127.0.0.1:4190 \
  agent-run node experiments/windows/unattended/storage-keeper.mjs

WM_CDP_PORT=9334 node experiments/windows/unattended/ctl.mjs open \
  'http://127.0.0.1:4190/windows.html?machine=q35&disk=40960&mem=2048&iso=/e1000-driver.iso&diskname=win-final-40g&net=wisp&wisp=wisp%3A%2F%2F127.0.0.1%3A6102%2F&boot=hd'
```

At OOBE, Shift+F10 opens the guest console. The driver CD is `D:` (the
installed system is `C:`):

```
pnputil /add-driver D:\e1g6032e.inf /install
pnputil /enum-drivers
ipconfig /all
getmac /v
```

## Measured result

**2026-11-29: the driver binds and the guest gets a working Wisp NIC.** The
installed Windows 10 Enterprise LTSC 2021 booted from its 40 GiB `IdbDisk`
with `bootOrder: "hd"` (`0x312`) and the CD attached; `D:` was the `E1000DRV`
volume. At the OOBE "Hi there" page, Shift+F10 opened
`C:\Windows\system32\cmd.exe` and:

```
C:\Windows\system32> pnputil /add-driver D:\e1g6032e.inf /install
Adding driver package:  e1g6032e.inf
Driver package added successfully.
Published Name:         oem2.inf
Driver package is up-to-date on device: PCI\VEN_8086&DEV_100E&SUBSYS_001E8086&REV_02\3&11583659&0&10

C:\Windows\system32> ipconfig /all
Ethernet adapter Ethernet:
   Description . . . . . . . . . : Intel(R) PRO/1000 MT Desktop Adapter
   Physical Address. . . . . . . : 00-22-15-27-67-29
   DHCP Enabled. . . . . . . . . : Yes
   IPv4 Address. . . . . . . . . : 192.168.86.100(Preferred)
   Subnet Mask . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . : 192.168.86.1
   DHCP Server . . . . . . . . . : 192.168.86.1
   DNS Servers . . . . . . . . . : 192.168.86.1

C:\Windows\system32> getmac /v
Ethernet   Intel(R) PRO/10  00-22-15-27-67-29  \Device\Tcpip_{22EE66A4-D31C-4057-8404-70CE959E0205}

C:\Windows\system32> pnputil /enum-drivers
Published Name:  oem2.inf
Original Name:   e1g6032e.inf
Provider Name:   Intel
Class Name:      Network adapters
Driver Version:  09/23/2008 8.3.15.0
Signer Name:     Microsoft Windows Hardware Compatibility Publisher
```

Real TCP egress through the Wisp relay, from the Windows guest:

```
C:\Windows\system32> curl -s -m 30 http://example.com
<!doctype html><html lang="en"><head><meta charset="utf-8">...
<title>Example Domain</title>...
```

OOBE then advanced from the region page to "Why did my PC restart?", and Next
entered its update phase ("Just a moment..."). After ~25 minutes it returned to
the region page and a second pass repeated the same flow.
`C:\Windows\Panther\UnattendGC\setuperr.log` records the different blocker:

```
[msoobe.exe] COMMIT: failed for plugin LocalUser Plugin with hr=0x800700490
[msoobe.exe] StartService for appsvc failed [0x8007042C]
```

**No desktop, user account or completed OOBE is claimed in this run.** The NIC
blocker is solved; the open one was OOBE's local-account/update loop in this
sysprepped tiny10 image. **Follow-up 2026-11-30:** OOBE was completed and a
local-account desktop reached on the same disk — see
[`../oobe/`](../oobe/README.md) and
[`../oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json`](../oobe/results/2026-11-30T00-08-00Z-win-oobe-desktop.json).
The driver CD from this directory was also carried on the OOBE tool CD, but the
driver store had persisted, so it was not re-installed.

Full timings, the exact SDK run and 13 reduced screenshots:
[`results/2026-11-29T20-26-00Z-win-e1000-oobe.json`](results/2026-11-29T20-26-00Z-win-e1000-oobe.json)
and `results/nic-*.png`. The run held `persisted()` true for the whole 1.5 h of
guest uptime, host free space never fell below 6.3 GB, and the 5.1 GB profile was
stopped cleanly (`window.machine.stop()` → `stopped`).

## Honest limits

- The driver is a 2008 Vista/Server 2008 WHQL package. It is the newest
  Microsoft-published x64 package for `DEV_100E`, not a Windows 10/11-signed
  driver; if Windows 10 rejected it, the exact `pnputil`/Device Manager error is
  the result.
- The CD is read-only media used once; it is not installed into the image's
  driver store permanently unless `pnputil /add-driver ... /install` persists it
  (the run records whether it does).
- The driver package and ISO stay outside git; only this script, the builder
  and the evidence are committed.
