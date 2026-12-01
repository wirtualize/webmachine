@echo off
rem Diagnostic: does bootmgr's *NTFS reader* change the outcome? The guest hash
rem of winload.efi already equals the ESD file, but that hash came through
rem WinPE's NTFS driver. bootmgr loads winload with its own NTFS code. Copy the
rem same 3 265 376-byte file to the FAT32 ESP (3.2 MB, fits) and point the
rem {default} entry at it: if the 0xc0000428 disappears and bootmgr instead
rem reports a missing \Windows on the ESP (0xc000000f), the signature check
rem passed and the NTFS read path was the problem; a repeated 0xc0000428 means
rem the file verification itself fails regardless of filesystem.
setlocal EnableExtensions
echo [WM] WM-FAT-WINLOAD
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined WIN goto :done
if not defined ESP goto :done
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] COPY-WINLOAD-TO-ESP %time%
copy /y %WIN%:\Windows\System32\winload.efi %ESP%:\winload.efi
echo [WM] COPY-EXIT=%errorlevel% %time%
dir %ESP%:\winload.efi
bcdedit /store %BCD% /set {default} device partition=%ESP%:
bcdedit /store %BCD% /set {default} osdevice partition=%ESP%:
bcdedit /store %BCD% /set {default} path \winload.efi
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] BCD-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] FAT-WINLOAD-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-FAT-WINLOAD STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
