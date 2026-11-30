@echo off
rem CPU/desktop/NIC evidence for the 2-vCPU Windows boot.
rem Run from a wm cmd prompt (Task Manager -> File -> Run new task -> cmd)
rem or from an elevated console: D:\smp.cmd. Writes C:\wm-smp.txt and
rem uploads it through the Wisp relay to the host collector.
set OUT=C:\wm-smp.txt
echo === whoami === > %OUT%
whoami >> %OUT% 2>&1
echo === version === >> %OUT%
ver >> %OUT% 2>&1
echo === hostname === >> %OUT%
hostname >> %OUT% 2>&1
echo === number_of_processors === >> %OUT%
echo NUMBER_OF_PROCESSORS=%NUMBER_OF_PROCESSORS% >> %OUT%
echo === wmic cpu === >> %OUT%
wmic cpu get Name,NumberOfCores,NumberOfLogicalProcessors /format:list >> %OUT% 2>&1
echo === wmic computersystem === >> %OUT%
wmic computersystem get NumberOfProcessors,NumberOfLogicalProcessors,Model /format:list >> %OUT% 2>&1
echo === systeminfo === >> %OUT%
systeminfo | findstr /i /C:"OS Name" /C:"OS Version" /C:"System Model" /C:"System Type" /C:"Processor" >> %OUT% 2>&1
echo === centralprocessor registry === >> %OUT%
reg query "HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor" >> %OUT% 2>&1
echo === ipconfig === >> %OUT%
ipconfig | findstr /i /C:"adapter" /C:"IPv4" /C:"Subnet" /C:"Gateway" >> %OUT% 2>&1
echo === explorer === >> %OUT%
tasklist | findstr /i /C:"explorer.exe" /C:"dwm.exe" >> %OUT% 2>&1
echo === session === >> %OUT%
query session >> %OUT% 2>&1
echo === http === >> %OUT%
curl -s -m 30 http://example.com | findstr /i title >> %OUT% 2>&1
curl -s -o NUL -w "http_status=%%{http_code}" -m 30 http://example.com >> %OUT% 2>&1
echo. >> %OUT%
echo === upload === >> %OUT%
curl -s -m 30 --data-binary @%OUT% http://192.168.0.156:8099/upload/smp
type %OUT%
