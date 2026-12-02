@echo off
rem BIOS boot files for the freshly applied 25H2 image PLUS COM1 boot debug.
rem The 25H2 winload.exe jumps to linear 0xb00a20dc (above RAM) after the boot
rem manager, so capture bootmgr/winload debug on the serial port at 115200 and
rem read /tmp/.../serial.txt from the driver afterwards.
setlocal EnableExtensions
echo [WM] WM-BIOS-BOOT-DEBUG
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
echo [WM] BOOTSECT-BEGIN %time%
bootsect /nt60 %WIN%: /mbr
echo [WM] BOOTSECT-EXIT=%errorlevel% %time%
echo [WM] BCDBOOT-BEGIN %time%
bcdboot %WIN%:\Windows /s %WIN%: /f BIOS
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
if not exist %WIN%:\boot\BCD goto :nobcd
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {bootmgr} bootdebug on
bcdedit /store %BCD% /set {bootmgr} debugtype Serial
bcdedit /store %BCD% /set {bootmgr} debugport 1
bcdedit /store %BCD% /set {bootmgr} baudrate 115200
bcdedit /store %BCD% /set {default} bootdebug on
bcdedit /store %BCD% /set {default} debug on
bcdedit /store %BCD% /set {default} debugtype Serial
bcdedit /store %BCD% /set {default} debugport 1
bcdedit /store %BCD% /set {default} baudrate 115200
echo [WM] DEBUG-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] BIOS-BOOT-DEBUG-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-BOOT-DEBUG STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
