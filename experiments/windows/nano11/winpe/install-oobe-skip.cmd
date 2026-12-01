@echo off
rem Complete OOBE without interactive input: place the oobeSystem answer file
rem where OOBE looks for it (Panther/ and Sysprep/) and put the proven OOBE-skip
rem script (local admin wm + setup/OOBE registry, experiments/windows/oobe/
rem skip.cmd) on the volume so it can be run from an OOBE Shift+F10 console if
rem the answer file is not picked up.
setlocal EnableExtensions
echo [WM] WM-INSTALL-OOBE-SKIP
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist C:\unattend-oobe.xml goto :nounattend
copy /y C:\unattend-oobe.xml %WIN%:\Windows\Panther\unattend.xml
copy /y C:\unattend-oobe.xml %WIN%:\Windows\System32\Sysprep\unattend.xml
echo [WM] UNATTEND-EXIT=%errorlevel%
if exist C:\oobe-skip.cmd copy /y C:\oobe-skip.cmd %WIN%:\oobe-skip.cmd
echo [WM] SKIP-EXIT=%errorlevel%
dir %WIN%:\Windows\Panther\unattend.xml
dir %WIN%:\oobe-skip.cmd
echo [WM] OOBE-SKIP-INSTALLED %date% %time%
goto :done
:nounattend
echo [WM] NO-UNATTEND-ON-MEDIA
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-INSTALL-OOBE-SKIP STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
