@echo off
rem Restore the stock BIOS BCD after the VBS experiment: hypervisor launch Auto,
rem no vsm/isolated-context overrides, bootlog/bootdebug/debug off. The goal is
rem to reproduce the 25H2 reset loop under the instrumented core (run-fat now
rem logs v64's last_reset reason, RIP, CR3 and the last six faults).
setlocal EnableExtensions
echo [WM] WM-BIOS-STOCK
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist %WIN%:\boot\BCD goto :nobcd
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {default} hypervisorlaunchtype Auto
bcdedit /store %BCD% /deletevalue {default} vsmlaunchtype
bcdedit /store %BCD% /deletevalue {default} isolatedcontext
bcdedit /store %BCD% /deletevalue {default} allowedinmemorysettings
bcdedit /store %BCD% /set {bootmgr} bootdebug off
bcdedit /store %BCD% /set {default} bootdebug off
bcdedit /store %BCD% /set {default} debug off
bcdedit /store %BCD% /set {default} bootlog off
echo [WM] SET-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] BIOS-STOCK-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-STOCK STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
