@echo off
rem Diagnostic: run Windows' own Authenticode verifier (WinVerifyTrust, generic
rem policy) inside the guest on stock Microsoft binaries, including the two
rem winload files bootmgr rejected with 0xc0000428. A non-zero status for
rem kernel32.dll as well means the emulator's trust/crypto path is broken; a
rem zero status means the files verify and bootmgr's failure is boot policy.
rem Restores the {default} entry to the NTFS winload afterwards.
setlocal EnableExtensions
echo [WM] WM-VERIFYTRUST
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] VERIFY-BASELINE %time%
%SYSTEMROOT%\System32\verifytrust.exe %SYSTEMROOT%\System32\kernel32.dll
echo [WM] VERIFY-25H2-WINLOAD %time%
%SYSTEMROOT%\System32\verifytrust.exe %ESP%:\winload.efi
echo [WM] VERIFY-19044-WINLOAD %time%
%SYSTEMROOT%\System32\verifytrust.exe %ESP%:\winload19044.efi
echo [WM] VERIFY-ESP-BOOTMGR %time%
%SYSTEMROOT%\System32\verifytrust.exe %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi
echo [WM] HASHES %time%
%SYSTEMROOT%\System32\hash256.exe %ESP%:\winload.efi
%SYSTEMROOT%\System32\hash256.exe %ESP%:\winload19044.efi
if defined WIN bcdedit /store %BCD% /set {default} device partition=%WIN%:
if defined WIN bcdedit /store %BCD% /set {default} osdevice partition=%WIN%:
bcdedit /store %BCD% /set {default} path \Windows\system32\winload.efi
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
del /q %ESP%:\winload.efi
del /q %ESP%:\winload19044.efi
echo [WM] RESTORED-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] VERIFYTRUST-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-VERIFYTRUST STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
