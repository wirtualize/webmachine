@echo off
rem Diagnostic: replace the preloaded ESP's 25H2 boot manager with the proven
rem Windows 10 19044 boot manager from this WinPE (X:\Windows\Boot\EFI), keeping
rem the BCD and the 25H2 \Windows volume untouched. Booting the target with
rem --no-media then tests two things at once: whether OVMF/IdbDisk can run a
rem boot manager that we know works (it boots this WinPE from the FAT media),
rem and whether the 25H2 boot manager (bootmgfw-25h2.efi) is the piece that
rem hangs at the BdsDxe screen.
setlocal EnableExtensions
echo [WM] WM-SWAP-BOOTMGR
echo.
echo ========================================================================
echo  WM-SWAP-BOOTMGR  19044 bootmgfw  over  the preloaded ESP  start %time%
echo ========================================================================
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined WIN goto :done
if not defined ESP goto :done
if not exist X:\Windows\Boot\EFI\bootmgfw.efi goto :nobootmgr
echo [WM] SAVE-25H2-BOOTMGR %time%
copy /y %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi %ESP%:\EFI\Microsoft\Boot\bootmgfw-25h2.efi
echo [WM] SWAP-BEGIN %time%
copy /y X:\Windows\Boot\EFI\bootmgfw.efi %ESP%:\EFI\Microsoft\Boot\bootmgfw.efi
copy /y X:\Windows\Boot\EFI\bootmgfw.efi %ESP%:\EFI\Boot\bootx64.efi
echo [WM] SWAP-EXIT=%errorlevel% %time%
dir %ESP%:\EFI\Microsoft\Boot\bootmgfw*.efi
dir %ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] SWAP-OK %date% %time%
goto :done
:nobootmgr
echo [WM] NO-WINPE-BOOTMGR: X:\Windows\Boot\EFI\bootmgfw.efi missing
:done
echo.
echo ========================================================================
echo  WM-SWAP-BOOTMGR STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
