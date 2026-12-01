@echo off
rem Diagnostic: does the guest's FAT32 write path corrupt data on the IdbDisk?
rem The ESP copy of bootmgfw.efi has a different sha256 than the ESD file and
rem WinVerifyTrust reports it unsigned, which points at the FAT write path
rem (bcdboot wrote it). Hash two known files, copy them to the ESP, hash the
rem copies, then hash the existing ESP bootmgfw. Results are echoed last.
setlocal EnableExtensions
echo [WM] WM-FAT-INTEGRITY
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set REPORT=%TEMP%\ft.txt
echo SOURCE X:\Windows\System32\ntoskrnl.exe > %REPORT%
%SYSTEMROOT%\System32\hash256.exe %SYSTEMROOT%\System32\ntoskrnl.exe >> %REPORT%
if defined WIN echo SOURCE %WIN%:\Windows\System32\winload.efi >> %REPORT%
if defined WIN %SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\System32\winload.efi >> %REPORT%
echo ESP-BOOTMGR %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi >> %REPORT%
%SYSTEMROOT%\System32\hash256.exe %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi >> %REPORT%
echo ESP-BOOTX64 %ESP%:\EFI\Boot\bootx64.efi >> %REPORT%
%SYSTEMROOT%\System32\hash256.exe %ESP%:\EFI\Boot\bootx64.efi >> %REPORT%
dir %ESP%:\EFI\Microsoft\Boot\BCD >> %REPORT%
echo [WM] COPY-TO-ESP %time%
copy /y %SYSTEMROOT%\System32\ntoskrnl.exe %ESP%:\t1.bin
if defined WIN copy /y %WIN%:\Windows\System32\winload.efi %ESP%:\t2.bin
echo [WM] HASH-COPIES %time%
echo COPY %ESP%:\t1.bin >> %REPORT%
%SYSTEMROOT%\System32\hash256.exe %ESP%:\t1.bin >> %REPORT%
if defined WIN echo COPY %ESP%:\t2.bin >> %REPORT%
if defined WIN %SYSTEMROOT%\System32\hash256.exe %ESP%:\t2.bin >> %REPORT%
del /q %ESP%:\t1.bin
del /q %ESP%:\t2.bin
echo.
echo ================= ESP integrity =================
type %REPORT%
echo =================================================
echo [WM] FAT-INTEGRITY-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-FAT-INTEGRITY STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
