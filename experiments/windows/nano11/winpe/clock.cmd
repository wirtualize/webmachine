@echo off
rem Diagnostic: does the page-level --faketime offset reach the emulated RTC?
rem Prints the guest clock before and after wpeinit and changes nothing.
setlocal EnableExtensions
echo [WM] WM-CLOCK
echo [WM] CLOCK-AT-LAUNCH %date% %time%
wpeinit
echo [WM] CLOCK-AFTER-WPEINIT %date% %time%
echo [WM] CLOCK-OK
echo.
echo ========================================================================
echo  WM-CLOCK STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
