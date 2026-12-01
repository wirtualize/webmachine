@echo off
rem BIOS boot beyond the logo: show the boot menu (bootmgr is alive and the BCD
rem parsed) and the driver list (sos on) so the stall point is visible, and
rem enable the boot log written to \Windows\ntbtlog.txt after a successful boot.
setlocal EnableExtensions
echo [WM] WM-BIOS-SOS
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {bootmgr} displaybootmenu Yes
bcdedit /store %BCD% /set {bootmgr} timeout 30
bcdedit /store %BCD% /set {default} sos on
bcdedit /store %BCD% /set {default} bootlog on
echo [WM] SOS-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
bcdedit /store %BCD% /enum {bootmgr}
echo [WM] BIOS-SOS-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-SOS STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
