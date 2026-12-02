@echo off
rem Read the 25H2 kernel's boot log after a reset attempt.
setlocal EnableExtensions
echo [WM] WM-READ-BOOTLOG
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
dir %WIN%:\Windows\ntbtlog.txt
echo [WM] BOOTLOG-BEGIN %time%
type %WIN%:\Windows\ntbtlog.txt
echo [WM] BOOTLOG-END %time%
echo [WM] SETUPERR %time%
type %WIN%:\Windows\Panther\setuperr.log
echo [WM] READ-BOOTLOG-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-READ-BOOTLOG STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
