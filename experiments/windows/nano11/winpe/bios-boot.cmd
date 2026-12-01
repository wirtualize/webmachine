@echo off
rem BIOS boot path: the previously working installed-Windows desktop under v64
rem ran SeaBIOS, not OVMF. The disk was returned to an MBR whose NTFS partition
rem is active (mbr-chunk.py). Write the Windows MBR/VBR boot code (bootsect) and
rem the BIOS boot files (bcdboot /f BIOS: \boot\bootmgr + \Boot\BCD on the
rem Windows volume), then print the entries.
setlocal EnableExtensions
echo [WM] WM-BIOS-BOOT
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist %WIN%:\Windows\Boot\PCAT\bootmgr echo [WM] NO-PCAT-BOOTMGR & goto :done
if not exist %WIN%:\Windows\System32\winload.exe echo [WM] NO-WINLOAD-EXE & goto :done
echo [WM] BOOTSECT-BEGIN %time%
bootsect /nt60 %WIN%: /mbr
echo [WM] BOOTSECT-EXIT=%errorlevel% %time%
echo [WM] BCDBOOT-BIOS-BEGIN %time%
bcdboot %WIN%:\Windows /s %WIN%: /f BIOS
echo [WM] BCDBOOT-BIOS-EXIT=%errorlevel% %time%
if not exist %WIN%:\boot\BCD goto :nobcd
echo [WM] BOOT-BCD-OK
bcdedit /store %WIN%:\boot\BCD /enum {default}
bcdedit /store %WIN%:\boot\BCD /enum {bootmgr}
echo [WM] BIOS-BOOT-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD: %WIN%:\boot\BCD missing
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME: winload.exe not found on D..Z
:done
echo.
echo ========================================================================
echo  WM-BIOS-BOOT STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
