@echo off
rem Diagnostic: hash the applied boot files inside the guest with hash256.exe
rem (injected into this WinPE; the trimmed imagen has no certutil). Compare with
rem the ESD files on the host: winload.efi c7986d854f73e8ff..., ntoskrnl.exe
rem 6975ad867e4b7795.... A mismatch means the host apply or the IndexedDB
rem preload changed bytes; a match means the 0xc0000428 is boot policy.
setlocal EnableExtensions
echo [WM] WM-HASHCHECK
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
bcdedit /store %BCD% /set {bootmgr} nointegritychecks off
bcdedit /store %BCD% /set {default} nointegritychecks off
bcdedit /store %BCD% /set {default} testsigning off
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] BCD-RESTORED-EXIT=%errorlevel% %time%
echo [WM] HASH-REPORT %time%
%SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\System32\winload.efi
%SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\System32\ntoskrnl.exe
%SYSTEMROOT%\System32\hash256.exe %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi
echo [WM] HASHCHECK-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-HASHCHECK STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
