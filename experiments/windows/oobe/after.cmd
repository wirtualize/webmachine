@echo off
rem Run once at the first interactive logon (HKLM RunOnce). Writes proof of the
rem session and uploads it through the Wisp relay to the host collector.
set OUT=C:\wm-after.txt
echo === whoami === > %OUT%
whoami >> %OUT% 2>&1
echo === version === >> %OUT%
ver >> %OUT% 2>&1
echo === session === >> %OUT%
query session >> %OUT% 2>&1
echo === explorer / shell processes === >> %OUT%
tasklist /v >> %OUT% 2>&1
echo === users === >> %OUT%
dir C:\Users >> %OUT% 2>&1
dir C:\Users\wm\Desktop >> %OUT% 2>&1
echo === ipconfig === >> %OUT%
ipconfig /all >> %OUT% 2>&1
echo === setup registry === >> %OUT%
reg query HKLM\SYSTEM\Setup >> %OUT% 2>&1
echo === winlogon === >> %OUT%
reg query "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" >> %OUT% 2>&1
echo === oobe registry === >> %OUT%
reg query HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\OOBE >> %OUT% 2>&1
echo === run once key === >> %OUT%
reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce" >> %OUT% 2>&1
echo === setuperr tail === >> %OUT%
type C:\Windows\Panther\UnattendGC\setuperr.log >> %OUT% 2>&1
curl -s -m 30 --data-binary @%OUT% http://192.168.0.156:8099/upload/after
