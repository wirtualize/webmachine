@echo off
rem The LTSC first boot was interrupted during OOBE ("Getting ready") by the
rem 30-minute run window, and the next boot showed the setup dialog "The
rem computer restarted unexpectedly or encountered an unexpected error".
rem Mark the setup child as complete in the offline SYSTEM hive (the documented
rem recovery: HKLM\SYSTEM\Setup\Status\ChildCompletion\setup.exe = 3) so the
rem next boot continues instead of failing.
setlocal EnableExtensions
echo [WM] WM-FIX-OOBE
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
echo [WM] QUERY-BEFORE %time%
reg load HKLM\WMSYS %WIN%:\Windows\System32\config\SYSTEM
echo [WM] LOAD-EXIT=%errorlevel%
reg query "HKLM\WMSYS\Setup\Status\ChildCompletion"
reg query "HKLM\WMSYS\Setup\Status\SysprepStatus"
echo [WM] SET-STATUS %time%
reg add "HKLM\WMSYS\Setup\Status\ChildCompletion" /v setup.exe /t REG_DWORD /d 3 /f
reg add "HKLM\WMSYS\Setup\Status\ChildCompletion" /v oobe.exe /t REG_DWORD /d 3 /f
echo [WM] ADD-EXIT=%errorlevel%
reg query "HKLM\WMSYS\Setup\Status\ChildCompletion"
reg unload HKLM\WMSYS
echo [WM] UNLOAD-EXIT=%errorlevel% %time%
echo [WM] FIX-OOBE-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-FIX-OOBE STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
