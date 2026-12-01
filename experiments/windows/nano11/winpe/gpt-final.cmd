@echo off
rem Final GPT attempt: bcdboot reset the BCD to the image template, so the
rem hypervisor launch is requested again (that hang is already measured). Turn
rem hypervisor, VSM and the isolated loader context off and print the entries.
setlocal EnableExtensions
echo [WM] WM-GPT-FINAL
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
echo [WM] ASSIGN-ESP %time%
(echo select disk 1 & echo select partition 1 & echo assign letter=S & echo exit) | diskpart
echo [WM] ASSIGN-EXIT=%errorlevel% %time%
if not exist S:\EFI\Boot\bootx64.efi goto :noesp
set BCD=S:\EFI\Microsoft\Boot\BCD
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
bcdedit /store %BCD% /set {default} vsmlaunchtype Off
bcdedit /store %BCD% /set {default} isolatedcontext No
bcdedit /store %BCD% /deletevalue {default} allowedinmemorysettings
echo [WM] SET-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] GPT-FINAL-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-ON-DISK
goto :done
:noesp
echo [WM] NO-ESP-FOUND
:done
echo.
echo ========================================================================
echo  WM-GPT-FINAL STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
