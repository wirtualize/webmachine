@echo off
rem ---------------------------------------------------------------------------
rem Phase 1 of the nano11 25H2 install: the Windows filesystem is applied
rem HOST-side (wimlib on install.esd -> ntfsresize -> sfdisk MBR image) and
rem preloaded into the 16 GiB IdbDisk on hdb: partition 1 is a 100 MiB 0xEF
rem FAT32 ESP seeded with efi\boot\bootx64.efi, partition 2 the NTFS volume.
rem This Windows 10 19044 WinPE (tiny10 boot.wim, started by winpeshl.ini)
rem only lets bcdboot write the UEFI boot files for the preloaded \Windows.
rem It must NOT partition or format anything: the preloaded image IS the
rem install. Every step echoes to the console, which run-fat.mjs captures as
rem canvas PNGs.
rem
rem Drive letters: WinPE auto-mounts the FAT media disk (hda) as C: and the
rem preloaded volumes on hdb as later letters. diskpart cannot re-letter an
rem MBR 0xEF ESP ("not supported on non-OEM partitions"), so the script does
rem not assign anything: it finds the Windows volume by winload.efi and the
rem ESP by efi\boot\bootx64.efi, skipping C: (the media has its own copy).
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
echo [WM] WM-PRELOAD-BOOT
echo.
echo ========================================================================
echo  WM-PRELOAD-BCDBOOT  nano11 25H2  host-applied NTFS  Disk 1  (MBR)
echo  start %date% %time%
echo ========================================================================
wpeinit
echo [WM] WPEINIT-DONE %time%
echo [WM] LIST-BEGIN %time%
(echo list disk & echo list volume & echo exit) | diskpart
echo [WM] LIST-EXIT=%errorlevel% %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined WIN goto :nowin
if not defined ESP goto :noesp
if not exist %WIN%:\Windows\System32\ntoskrnl.exe goto :nowin
echo [WM] VOL-WIN %time%
vol %WIN%:
echo [WM] VOL-ESP %time%
vol %ESP%:
dir %ESP%:\EFI\Boot
echo [WM] BCDBOOT-BEGIN %time%
bcdboot %WIN%:\Windows /s %ESP%: /f UEFI
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
if exist %ESP%:\EFI\Microsoft\Boot\BCD goto :bcdok
echo [WM] ESP-BCD-MISSING
goto :done
:bcdok
echo [WM] ESP-BCD-OK
dir %ESP%:\EFI\Microsoft\Boot
echo [WM] PRELOAD-BCDBOOT-COMPLETE %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-ON-DISK: winload.efi/ntoskrnl.exe not found on D..Z
goto :done
:noesp
echo [WM] NO-ESP-FOUND: efi\boot\bootx64.efi not found on D..Z
:done
echo.
echo ========================================================================
echo  WM-PRELOAD-BCDBOOT STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
