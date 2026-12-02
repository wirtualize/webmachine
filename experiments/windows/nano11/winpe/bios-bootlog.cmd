@echo off
rem The 25H2 kernel resets during early init (boot debug shows winload loading
rem ntoskrnl and a kd init, then a retry every ~60 s). Turn the debug transport
rem off (it only adds the retry loop) and enable bootlog so the kernel writes
rem \Windows\ntbtlog.txt with the drivers it loaded before the reset.
setlocal EnableExtensions
echo [WM] WM-BIOS-BOOTLOG
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist %WIN%:\boot\BCD goto :nobcd
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {bootmgr} bootdebug off
bcdedit /store %BCD% /set {default} bootdebug off
bcdedit /store %BCD% /set {default} debug off
bcdedit /store %BCD% /set {default} bootlog on
echo [WM] SET-EXIT=%errorlevel% %time%
if exist %WIN%:\Windows\ntbtlog.txt del /q %WIN%:\Windows\ntbtlog.txt
bcdedit /store %BCD% /enum {default}
echo [WM] BIOS-BOOTLOG-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-BOOTLOG STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
