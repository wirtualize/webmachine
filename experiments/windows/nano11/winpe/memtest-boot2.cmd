@echo off
rem The BIOS boot reaches the Windows logo then spins at linear IP 0xb00a20dc
rem (above RAM). Test whether the BIOS boot manager can load and execute any
rem boot application from this disk: copy memtest.exe from the media to the
rem volume's \boot and point {default} at it instead of winload.exe.
setlocal EnableExtensions
echo [WM] WM-MEMTEST-BOOT2
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist C:\boot\memtest.exe goto :nomedia
echo [WM] COPY-MEMTEST %time%
copy /y C:\boot\memtest.exe %WIN%:\boot\memtest.exe
echo [WM] COPY-EXIT=%errorlevel% %time%
if not exist %WIN%:\boot\memtest.exe goto :nomer
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {default} path \boot\memtest.exe
bcdedit /store %BCD% /set {default} description "MemTest86"
bcdedit /store %BCD% /set {bootmgr} displaybootmenu No
echo [WM] MEMTEST-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] MEMTEST-BOOT2-OK %date% %time%
goto :done
:nomedia
echo [WM] NO-MEDIA-MEMTEST: C:\boot\memtest.exe missing
goto :done
:nomer
echo [WM] NO-DISK-MEMTEST
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-MEMTEST-BOOT2 STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
