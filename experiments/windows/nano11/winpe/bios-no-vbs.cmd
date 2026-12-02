@echo off
rem The 25H2 kernel resets after KD init, before the driver phase, independent
rem of RAM size and of the configurable SSE/AVX/BMI/MOVBE/XSAVE set. Windows 11
rem enables VBS/Memory Integrity by default, so the kernel tries to launch the
rem hypervisor early; v64 has no VMX. Turn the hypervisor/VSM launch and the
rem isolated loader context off and try again.
setlocal EnableExtensions
echo [WM] WM-BIOS-NO-VBS
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
if not exist %WIN%:\boot\BCD goto :nobcd
set BCD=%WIN%:\boot\BCD
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
bcdedit /store %BCD% /set {default} vsmlaunchtype Off
bcdedit /store %BCD% /set {default} isolatedcontext No
bcdedit /store %BCD% /deletevalue {default} allowedinmemorysettings
bcdedit /store %BCD% /set {bootmgr} bootdebug off
bcdedit /store %BCD% /set {default} bootdebug off
bcdedit /store %BCD% /set {default} debug off
bcdedit /store %BCD% /set {default} bootlog on
echo [WM] SET-EXIT=%errorlevel% %time%
bcdedit /store %BCD% /enum {default}
echo [WM] BIOS-NO-VBS-OK %date% %time%
goto :done
:nobcd
echo [WM] NO-BOOT-BCD
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-BIOS-NO-VBS STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
