@echo off
rem ---------------------------------------------------------------------------
rem Apply nano11's Windows 11 25H2 install.esd onto Disk 1 from a Windows 10
rem 19044 WinPE (tiny10's boot.wim), then write a UEFI BCD. Started by
rem winpeshl.ini; every step prints to the console, which run-fat.mjs captures
rem as canvas PNGs. No Windows Setup runs and no answer file is consumed.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions
echo.
echo ========================================================================
echo  WM-DISM-INSTALL  nano11 25H2  install.esd  -^>  Disk 1  (GPT)
echo  start %date% %time%
echo ========================================================================
wpeinit
echo [WM] WPEINIT-DONE %time%
set MEDIA=
for %%i in (D E F G H I J K L M N O) do if exist %%i:\sources\install.esd set MEDIA=%%i:
if "%MEDIA%"=="" goto :nomed
echo [WM] MEDIA=%MEDIA% %time%
echo [WM] DISKPART-BEGIN %time%
diskpart /s %SYSTEMROOT%\System32\wmpart.txt
echo [WM] DISKPART-EXIT=%errorlevel% %time%
if not exist C:\ goto :noc
if not exist S:\ goto :noc
echo [WM] C: and S: exist after diskpart
dir C:\
echo [WM] DISM-ESD-BEGIN %time%
dism /Apply-Image /ImageFile:%MEDIA%\sources\install.esd /Index:1 /ApplyDir:C:\ /ScratchDir:C:\ /LogPath:C:\dism-esd.log /LogLevel:3
echo [WM] DISM-ESD-EXIT=%errorlevel% %time%
if exist C:\Windows\System32\ntoskrnl.exe goto :bcdboot
echo [WM] ESD-APPLY-NO-KERNEL; exporting image 1 to C:\install.wim
dism /Export-Image /SourceImageFile:%MEDIA%\sources\install.esd /SourceIndex:1 /DestinationImageFile:C:\install.wim /Compress:max /LogPath:C:\dism-export.log /LogLevel:3
echo [WM] DISM-EXPORT-EXIT=%errorlevel% %time%
dism /Apply-Image /ImageFile:C:\install.wim /Index:1 /ApplyDir:C:\ /ScratchDir:C:\ /LogPath:C:\dism-wim.log /LogLevel:3
echo [WM] DISM-WIM-EXIT=%errorlevel% %time%
if not exist C:\Windows\System32\ntoskrnl.exe goto :applyfail
:bcdboot
echo [WM] APPLY-OK; BCDBOOT-BEGIN %time%
bcdboot C:\Windows /s S: /f UEFI
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
if exist S:\EFI\Microsoft\Boot\BCD goto :bcdok
echo [WM] ESP-BCD-MISSING
goto :verify
:bcdok
echo [WM] ESP-BCD-OK
:verify
dir S:\EFI\Microsoft\Boot
dir C:\Windows\System32\ntoskrnl.exe
copy /y %SYSTEMROOT%\System32\wminstall.cmd C:\Windows\wminstall.cmd >nul
echo [WM] INSTALL-COMPLETE %date% %time%
goto :done
:nomed
echo [WM] MEDIA-NOT-FOUND (no <drive>:\sources\install.esd among D..O)
goto :done
:noc
echo [WM] PARTITIONING-FAILED (C: or S: missing after diskpart)
goto :done
:applyfail
echo [WM] APPLY-FAILED (no C:\Windows\System32\ntoskrnl.exe)
:done
echo.
echo ========================================================================
echo  WM-DISM-INSTALL STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
