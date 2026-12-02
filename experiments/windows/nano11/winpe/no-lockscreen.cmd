@echo off
rem Reach the desktop without interactive input on the lock screen (the page
rem forwards no mouse events and the lock screen ignored injected keys):
rem disable the lock screen (NoLockScreen policy) and repeat the autologon
rem settings with the machine's own computer name read from the offline hive.
setlocal EnableExtensions
echo [WM] WM-NO-LOCKSCREEN
wpeinit
echo [WM] WPEINIT-DONE %time%
set WIN=
for %%i in (D E F G H I J K L M N O P Q R S T U V W Y Z) do if not defined WIN if exist %%i:\Windows\System32\winload.exe set WIN=%%i
echo [WM] WIN=%WIN% %time%
if not defined WIN goto :nowin
reg load HKLM\WMSYS %WIN%:\Windows\System32\config\SYSTEM
reg load HKLM\WMSW %WIN%:\Windows\System32\config\SOFTWARE
echo [WM] LOAD-EXIT=%errorlevel%
reg query "HKLM\WMSYS\ControlSet001\Control\ComputerName\ComputerName" /v ComputerName
for /f "tokens=3" %%a in ('reg query "HKLM\WMSYS\ControlSet001\Control\ComputerName\ComputerName" /v ComputerName ^| find /i "ComputerName"') do set CNAME=%%a
echo [WM] COMPUTERNAME=%CNAME%
reg add "HKLM\WMSW\Policies\Microsoft\Windows\Personalization" /v NoLockScreen /t REG_DWORD /d 1 /f
reg add "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon /t REG_SZ /d 1 /f
reg add "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultUserName /t REG_SZ /d wm /f
reg add "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultPassword /t REG_SZ /d "Wm2026Lab#" /f
reg add "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultDomainName /t REG_SZ /d "%CNAME%" /f
reg add "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoLogonCount /t REG_DWORD /d 0 /f
echo [WM] SET-EXIT=%errorlevel%
reg query "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon
reg query "HKLM\WMSW\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultDomainName
reg query "HKLM\WMSW\Policies\Microsoft\Windows\Personalization" /v NoLockScreen
reg unload HKLM\WMSW
reg unload HKLM\WMSYS
echo [WM] NO-LOCKSCREEN-OK %date% %time%
goto :done
:nowin
echo [WM] NO-WINDOWS-VOLUME
:done
echo.
echo ========================================================================
echo  WM-NO-LOCKSCREEN STOPPED - the machine stays up for host inspection
echo ========================================================================
pause
