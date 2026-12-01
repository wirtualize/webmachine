@echo off
rem Diagnostic: GPT layout. A GPT ESP gets no automatic drive letter the way
rem the MBR 0xEF volume did, and diskpart CAN assign one on GPT (the
rem "not supported on non-OEM partitions" error was MBR-specific), so assign S:
rem explicitly and let bcdboot write GUID device references.
setlocal EnableExtensions
echo [WM] WM-BCDBOOT-GPT2
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
echo [WM] ASSIGN-ESP %time%
(echo select disk 1 & echo select partition 1 & echo assign letter=S & echo list volume & echo exit) | diskpart
echo [WM] ASSIGN-EXIT=%errorlevel% %time%
if not exist S:\EFI\Boot\bootx64.efi goto :noesp
echo [WM] ESP-OK %time%
echo [WM] BCDBOOT-BEGIN %time%
bcdboot %WIN%:\Windows /s S: /f UEFI
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
set BCD=S:\EFI\Microsoft\Boot\BCD
echo [WM] ENUM-DEFAULT %time%
bcdedit /store %BCD% /enum {default}
echo [WM] ENUM-BOOTMGR %time%
bcdedit /store %BCD% /enum {bootmgr}
echo [WM] BCDBOOT-GPT2-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-ON-DISK
goto :done
:noesp
echo [WM] NO-ESP-FOUND: S:\EFI\Boot\bootx64.efi missing after assign
:done
echo.
echo ========================================================================
echo  WM-BCDBOOT-GPT2 STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
