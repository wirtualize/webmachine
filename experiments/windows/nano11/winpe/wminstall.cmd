@echo off
rem ---------------------------------------------------------------------------
rem Apply nano11's Windows 11 25H2 install.esd onto Disk 1 from a Windows 10
rem 19044 WinPE (tiny10's boot.wim), then write a UEFI BCD. Started by
rem winpeshl.ini; every step prints to the console, which run-fat.mjs captures
rem as canvas PNGs. No Windows Setup runs and no answer file is consumed.
rem
rem WinPE mounts the MBR/FAT32 media ESP as C: by itself (it cannot be
rem re-lettered: diskpart reports "not supported on non-OEM partitions" for
rem MBR type 0xEF). The target gets WinPE letters S: (ESP) and W: (Windows);
rem the installed Windows letters its own OS volume C: independently.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
echo.
echo ========================================================================
echo  WM-DISM-INSTALL  nano11 25H2  install.esd  onto  Disk 1  (GPT)
echo  start %date% %time%
echo ========================================================================
wpeinit
echo [WM] WPEINIT-DONE %time%
set MEDIA=
if exist C:\sources\install.esd set MEDIA=C:
if "%MEDIA%"=="" for %%i in (D E F G H I J K L M N O P Q R S T U V) do if exist %%i:\sources\install.esd set MEDIA=%%i:
if "%MEDIA%"=="" goto :nomed
echo [WM] MEDIA=%MEDIA% %time%
rem No automount: the freshly created NTFS volume must not grab a letter, so
rem the explicit "assign letter=W" is the only way it gets one.
mountvol /N
echo [WM] AUTOMOUNT-OFF-EXIT=%errorlevel% %time%
echo [WM] DISKPART-BEGIN %time%
diskpart /s %SYSTEMROOT%\System32\wmpart.txt
echo [WM] DISKPART-EXIT=%errorlevel% %time%
if not exist S:\ goto :noc
if not exist W:\ goto :noc
echo [WM] S: and W: exist after diskpart
vol S:
vol W:
echo [WM] DISM-ESD-BEGIN %time%
dism /Apply-Image /ImageFile:%MEDIA%\sources\install.esd /Index:1 /ApplyDir:W:\ /ScratchDir:W:\ /LogPath:W:\dism-esd.log /LogLevel:3
echo [WM] DISM-ESD-EXIT=%errorlevel% %time%
if exist W:\Windows\System32\ntoskrnl.exe goto :bcdboot
echo [WM] ESD-APPLY-NO-KERNEL; exporting image 1 to W:\install.wim
dism /Export-Image /SourceImageFile:%MEDIA%\sources\install.esd /SourceIndex:1 /DestinationImageFile:W:\install.wim /Compress:max /LogPath:W:\dism-export.log /LogLevel:3
echo [WM] DISM-EXPORT-EXIT=%errorlevel% %time%
dism /Apply-Image /ImageFile:W:\install.wim /Index:1 /ApplyDir:W:\ /ScratchDir:W:\ /LogPath:W:\dism-wim.log /LogLevel:3
echo [WM] DISM-WIM-EXIT=%errorlevel% %time%
if not exist W:\Windows\System32\ntoskrnl.exe goto :applyfail
:bcdboot
echo [WM] APPLY-OK; BCDBOOT-BEGIN %time%
bcdboot W:\Windows /s S: /f UEFI
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
if exist S:\EFI\Microsoft\Boot\BCD goto :bcdok
echo [WM] ESP-BCD-MISSING
goto :verify
:bcdok
echo [WM] ESP-BCD-OK
:verify
dir S:\EFI\Microsoft\Boot
dir W:\Windows\System32\ntoskrnl.exe
copy /y %SYSTEMROOT%\System32\wminstall.cmd W:\Windows\wminstall.cmd >nul
echo [WM] INSTALL-COMPLETE %date% %time%
goto :done
:nomed
echo [WM] MEDIA-NOT-FOUND: no sources\install.esd on C: or D..V
goto :done
:noc
echo [WM] PARTITIONING-FAILED: S: or W: missing after diskpart
goto :done
:applyfail
echo [WM] APPLY-FAILED: no W:\Windows\System32\ntoskrnl.exe
:done
echo.
echo ========================================================================
echo  WM-DISM-INSTALL STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
