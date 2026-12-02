@echo off
rem Dump the CPUID leaves the 25H2 kernel sees during early init. Redirected to
rem a file and typed last so the canvas shows the whole report.
setlocal EnableExtensions
echo [WM] WM-CPUID
wpeinit
echo [WM] WPEINIT-DONE %time%
%SYSTEMROOT%\System32\cpuid.exe > %TEMP%\cpuid.txt
echo [WM] CPUID-BEGIN %time%
type %TEMP%\cpuid.txt
echo [WM] CPUID-END %time%
echo.
echo ========================================================================
echo  WM-CPUID STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
