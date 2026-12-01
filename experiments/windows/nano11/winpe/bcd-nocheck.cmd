@echo off
rem Diagnostic: keep the proven 19044 boot manager on the preloaded ESP and
rem turn off boot integrity checks on the BCD, then try to hand off to the
rem unmodified 25H2 winload.efi (Authenticode digest matches its PKCS#7, so a
rem 0xc0000428 here is a policy decision, not a patched file). Prints the whole
rem store so the recorded BCD is evidence rather than a guess.
setlocal EnableExtensions
echo [WM] WM-BCD-NOCHECK
echo ========================================================================
echo  WM-BCD-NOCHECK  nointegritychecks on {bootmgr} and {default}  %time%
echo ========================================================================
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] BCD-ENUM-BEFORE %time%
bcdedit /store %BCD% /enum all
echo [WM] NOCHECK-BOOTMGR %time%
bcdedit /store %BCD% /set {bootmgr} nointegritychecks on
echo [WM] NOCHECK-BOOTMGR-EXIT=%errorlevel%
bcdedit /store %BCD% /set {default} nointegritychecks on
echo [WM] NOCHECK-DEFAULT-EXIT=%errorlevel%
bcdedit /store %BCD% /set {default} testsigning on
echo [WM] TESTSIGNING-EXIT=%errorlevel%
echo [WM] BCD-ENUM-AFTER %time%
bcdedit /store %BCD% /enum all
echo [WM] NOCHECK-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-BCD-NOCHECK STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
