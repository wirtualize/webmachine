@echo off
rem Final state for the preloaded nano11 25H2 disk: restore the original 25H2
rem boot manager from the copy saved by swap-bootmgr.cmd, undo the diagnostic
rem BCD settings, and disable the hypervisor launch type (the 25H2 BCD template
rem carries hypervisor serial-debug settings; v64 has no VMX, so a requested
rem hypervisor is a plausible silent-hang path). Prints the final {default}
rem entry so the recorded state is exact.
setlocal EnableExtensions
echo [WM] WM-RESTORE-DEFAULT
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
if not exist %ESP%:\EFI\Microsoft\Boot\bootmgfw-25h2.efi goto :bcd
echo [WM] RESTORE-25H2-BOOTMGR %time%
copy /y %ESP%:\EFI\Microsoft\Boot\bootmgfw-25h2.efi %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi
copy /y %ESP%:\EFI\Microsoft\Boot\bootmgfw-25h2.efi %ESP%:\EFI\Boot\bootx64.efi
del /q %ESP%:\EFI\Microsoft\Boot\bootmgfw-25h2.efi
echo [WM] RESTORE-EXIT=%errorlevel%
:bcd
bcdedit /store %BCD% /set {bootmgr} nointegritychecks off
bcdedit /store %BCD% /set {default} nointegritychecks off
bcdedit /store %BCD% /set {default} testsigning off
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] HYPERVISOR-OFF-EXIT=%errorlevel% %time%
dir %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi
echo [WM] BCD-DEFAULT %time%
bcdedit /store %BCD% /enum {default}
echo [WM] RESTORE-DEFAULT-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-RESTORE-DEFAULT STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
