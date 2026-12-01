@echo off
rem The BIOS boot reaches the Windows logo and then spins at a linear IP of
rem 0xb00a20dc (above RAM, PCI MMIO). Test whether the BIOS boot manager can
rem load and execute any boot application from this disk: point {default} at
rem \boot\memtest.exe (shipped by bcdboot) instead of winload.exe.
setlocal EnableExtensions
echo [WM] WM-MEMTEST-BOOT
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
echo [WM] DIR-BOOT %time%
dir %WIN%:\boot
if not exist %WIN%:\boot\memtest.exe goto :nomer
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {default} path \boot\memtest.exe
bcdedit /store %BCD% /set {default} description "MemTest86"
echo [WM] MEMTEST-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] MEMTEST-BOOT-OK %date% %time%
goto :done
:nomer
echo [WM] NO-MEMTEST: %WIN%:\boot\memtest.exe missing
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-MEMTEST-BOOT STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
