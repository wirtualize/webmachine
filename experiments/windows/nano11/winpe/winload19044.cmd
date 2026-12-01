@echo off
rem Diagnostic: is 0xc0000428 specific to the 25H2 winload file, or does bootmgr
rem reject any partition-based OS loader in this environment? Copy the 19044
rem winload that this WinPE itself booted from its ramdisk (X:\Windows\System32)
rem to the FAT32 ESP and point {default} at it. If this file is accepted, the
rem next screen is a missing-\Windows error (0xc000000f) instead of 0xc0000428;
rem if the signature error repeats, the environment/BCD rejects both files.
setlocal EnableExtensions
echo [WM] WM-WINLOAD-19044
wpeinit
echo [WM] WPEINIT-DONE %time%
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] ESP=%ESP% %time%
if not defined ESP goto :done
if not exist %SYSTEMROOT%\System32\winload.efi goto :nowl
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] COPY-19044-WINLOAD %time%
copy /y %SYSTEMROOT%\System32\winload.efi %ESP%:\winload19044.efi
echo [WM] COPY-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /set {default} device partition=%ESP%:
bcdedit /store %BCD% /set {default} osdevice partition=%ESP%:
bcdedit /store %BCD% /set {default} path \winload19044.efi
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] BCD-EXIT=%errorlevel% %time%
dir %ESP%:\winload*.efi
bcdedit /store %BCD% /enum {default}
echo [WM] WINLOAD-19044-OK %date% %time%
goto :done
:nowl
echo [WM] NO-WINPE-WINLOAD: %SYSTEMROOT%\System32\winload.efi missing
:done
echo.
echo ========================================================================
echo  WM-WINLOAD-19044 STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
