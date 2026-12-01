@echo off
rem Diagnostic: run Windows' own Authenticode verifier (WinVerifyTrust, generic
rem policy) inside the guest on stock Microsoft binaries, including the two
rem winload files bootmgr rejected with 0xc0000428. A non-zero status for
rem kernel32.dll as well means the emulator's trust/crypto path is broken; a
rem zero status means the files verify and bootmgr's failure is boot policy.
rem Results are collected in a file and echoed last so the canvas shows them.
setlocal EnableExtensions
echo [WM] WM-VERIFYTRUST2
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set REPORT=%TEMP%\vt.txt
%SYSTEMROOT%\System32\verifytrust.exe %SYSTEMROOT%\System32\kernel32.dll > %REPORT%
%SYSTEMROOT%\System32\verifytrust.exe %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi >> %REPORT%
%SYSTEMROOT%\System32\verifytrust.exe %WIN%:\Windows\System32\winload.efi >> %REPORT%
%SYSTEMROOT%\System32\verifytrust.exe %WIN%:\Windows\System32\ntoskrnl.exe >> %REPORT%
echo [WM] VERIFY-DONE %time%
echo.
echo ================= WinVerifyTrust results =================
type %REPORT%
echo ==========================================================
echo [WM] VERIFYTRUST2-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-VERIFYTRUST2 STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
