@echo off
rem Diagnostic: the ESP's bootmgfw.efi (written by bcdboot) is 2 855 368 bytes
rem but differs from the ESD's \Windows\Boot\EFI\bootmgfw.efi in a way that
rem shifts the PE header (e_lfanew 232 vs 240) and breaks its signature, while
rem bootmgr.efi matches the ESD exactly. Hash the applied image's boot files to
rem see whether the difference comes from the apply or from bcdboot.
setlocal EnableExtensions
echo [WM] WM-HASH-BOOTFILES
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :done
echo.
echo ============ applied image boot files ============
%SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\Boot\EFI\bootmgfw.efi
%SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\Boot\EFI\bootmgr.efi
%SYSTEMROOT%\System32\hash256.exe %WIN%:\Windows\Boot\EFI\boot.stl
echo ==================================================
echo [WM] HASH-BOOTFILES-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-HASH-BOOTFILES STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
