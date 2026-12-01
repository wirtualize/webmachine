@echo off
rem Diagnostic: the disk was converted from MBR to GPT over the same partition
rem offsets (gpt-chunks.py) so bcdboot writes GUID device references instead of
rem the letter-based partition=E: the MBR layout produced. Rewrites the boot
rem files and prints the resulting entries.
setlocal EnableExtensions
echo [WM] WM-BCDBOOT-GPT
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined WIN goto :nowin
if not defined ESP goto :noesp
echo [WM] DISK-LAYOUT %time%
(echo list disk & echo select disk 1 & echo list partition & echo exit) | diskpart
echo [WM] BCDBOOT-BEGIN %time%
bcdboot %WIN%:\Windows /s %ESP%: /f UEFI
echo [WM] BCDBOOT-EXIT=%errorlevel% %time%
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
echo [WM] ENUM-DEFAULT %time%
bcdedit /store %BCD% /enum {default}
echo [WM] ENUM-BOOTMGR %time%
bcdedit /store %BCD% /enum {bootmgr}
echo [WM] BCDBOOT-GPT-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-ON-DISK
goto :done
:noesp
echo [WM] NO-ESP-FOUND
:done
echo.
echo ========================================================================
echo  WM-BCDBOOT-GPT STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
