@echo off
rem Enable the kernel debugger on COM1 (115200) so a bugcheck sends its
rem DBGKD packets to the emulated UART and waits for a debugger instead of
rem resetting. run-fat captures the raw bytes (WM-SERIAL-CAPTURE) and the KD
rem packet payload carries the bugcheck text/code.
setlocal EnableExtensions
echo [WM] WM-BIOS-KD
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
bcdedit /store %BCD% /set {default} bootlog off
bcdedit /store %BCD% /set {default} debug on
bcdedit /store %BCD% /set {default} debugtype Serial
bcdedit /store %BCD% /set {default} debugport 1
bcdedit /store %BCD% /set {default} baudrate 115200
echo [WM] SET-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] BIOS-KD-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-KD STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
