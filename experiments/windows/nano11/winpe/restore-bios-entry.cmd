@echo off
rem Restore the BIOS boot entry to the installed Windows after the memtest
rem probe, and turn the diagnostic display settings off, so the disk is left in
rem the normal state (\\boot\\bootmgr -> \\Boot\\BCD -> \\Windows\\system32\\winload.exe).
setlocal EnableExtensions
echo [WM] WM-RESTORE-BIOS-ENTRY
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {default} path \Windows\system32\winload.exe
bcdedit /store %BCD% /set {default} description "Windows 11"
bcdedit /store %BCD% /set {default} sos off
bcdedit /store %BCD% /set {default} bootlog off
bcdedit /store %BCD% /set {bootmgr} displaybootmenu No
echo [WM] RESTORE-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] RESTORE-BIOS-ENTRY-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-RESTORE-BIOS-ENTRY STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
