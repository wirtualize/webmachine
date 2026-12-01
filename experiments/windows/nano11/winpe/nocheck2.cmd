@echo off
rem Diagnostic: with the hypervisor launch disabled the 25H2 boot manager now
rem draws its recovery screen 0xc0000428 ("digital signature for this file
rem couldn't be verified") instead of hanging. Verify that the winload.efi on
rem the preloaded volume is byte-identical to the ESD file (expected sha256
rem c7986d854f73e8ff...), then turn integrity checks off and let bootmgr try the
rem handoff again. Prints the full {default} entry as evidence.
setlocal EnableExtensions
echo [WM] WM-NOCHECK2
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined WIN goto :done
if not defined ESP goto :done
echo [WM] WINLOAD-SHA256 %time%
certutil -hashfile %WIN%:\Windows\System32\winload.efi SHA256
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
bcdedit /store %BCD% /set {bootmgr} nointegritychecks on
bcdedit /store %BCD% /set {default} nointegritychecks on
bcdedit /store %BCD% /set {default} testsigning on
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] NOCHECK2-EXIT=%errorlevel% %time%
echo [WM] BCD-DEFAULT %time%
bcdedit /store %BCD% /enum {default}
echo [WM] NOCHECK2-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-NOCHECK2 STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
