@echo off
rem Diagnostic: the 25H2 BCD template carries VBS/HVCI settings
rem (isolatedcontext Yes, allowedinmemorysettings 0x15000075). An isolated
rem loader context is established by the hypervisor, and v64 has no VMX/SVM.
rem WinVerifyTrust already reports the winload as trusted inside the guest, so
rem try turning the isolated context and VSM launch off before blaming the
rem signature policy.
setlocal EnableExtensions
echo [WM] WM-NO-ISOLATION
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.efi set WIN=%%i
set ESP=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined ESP if exist %%i:\efi\boot\bootx64.efi set ESP=%%i
echo [WM] WIN=%WIN% ESP=%ESP% %time%
if not defined ESP goto :done
set BCD=%ESP%:\EFI\Microsoft\Boot\BCD
bcdedit /store %BCD% /set {default} isolatedcontext No
echo [WM] ISOLATED-EXIT=%errorlevel%
bcdedit /store %BCD% /set {default} vsmlaunchtype Off
echo [WM] VSM-EXIT=%errorlevel%
bcdedit /store %BCD% /set {default} hypervisorlaunchtype off
echo [WM] HYPERVISOR-EXIT=%errorlevel%
bcdedit /store %BCD% /deletevalue {default} allowedinmemorysettings
echo [WM] IMEM-EXIT=%errorlevel%
bcdedit /store %BCD% /enum {default}
echo [WM] NO-ISOLATION-OK %date% %time%
:done
echo.
echo ========================================================================
echo  WM-NO-ISOLATION STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
