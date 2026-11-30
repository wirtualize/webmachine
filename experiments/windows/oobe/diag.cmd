@echo off
rem Dump pre-reboot evidence to C:\wm-diag.txt, print it, and upload it if the NIC works.
set OUT=C:\wm-diag.txt
echo === version === > %OUT%
ver >> %OUT% 2>&1
echo === whoami === >> %OUT%
whoami >> %OUT% 2>&1
echo === net user wm === >> %OUT%
net user wm >> %OUT% 2>&1
echo === net localgroup administrators === >> %OUT%
net localgroup administrators >> %OUT% 2>&1
echo === ipconfig /all === >> %OUT%
ipconfig /all >> %OUT% 2>&1
echo === net session / getmac === >> %OUT%
getmac /v >> %OUT% 2>&1
echo === setup registry === >> %OUT%
reg query HKLM\SYSTEM\Setup >> %OUT% 2>&1
reg query "HKLM\SYSTEM\Setup\Status\ChildCompletion" >> %OUT% 2>&1
echo === oobe registry === >> %OUT%
reg query HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\OOBE >> %OUT% 2>&1
echo === winlogon === >> %OUT%
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v AutoAdminLogon >> %OUT% 2>&1
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DefaultUserName >> %OUT% 2>&1
echo === drivers (network) === >> %OUT%
pnputil /enum-drivers >> %OUT% 2>&1
echo === users on disk === >> %OUT%
dir C:\Users >> %OUT% 2>&1
echo === setuperr tail === >> %OUT%
type C:\Windows\Panther\UnattendGC\setuperr.log >> %OUT% 2>&1
type %OUT%
curl -s -m 30 --data-binary @%OUT% http://192.168.0.156:8099/upload/diag
echo === wm diag: done ===
