@echo off
rem Run this ONCE on the SERVER computer so other computers on the clinic network can connect.
rem It opens port 3000 in Windows Firewall for trusted (Private) networks only.

net session >nul 2>&1
if errorlevel 1 (
  echo Asking Windows for administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo.
echo  Opening port 3000 for DentoSense on Private and Domain networks...
netsh advfirewall firewall delete rule name="DentoSense" >nul 2>&1
netsh advfirewall firewall add rule name="DentoSense" dir=in action=allow protocol=TCP localport=3000 profile=private,domain
echo.
echo  Windows only allows this on networks marked "Private". Your current network(s):
powershell -NoProfile -Command "Get-NetConnectionProfile | Format-Table Name, InterfaceAlias, NetworkCategory -AutoSize"
echo.
echo  If the clinic network shows "Public", DentoSense will not be reachable from other computers.
choice /C YN /M " Mark the networks this computer is connected to now as Private (trusted clinic network)"
if errorlevel 2 goto done
powershell -NoProfile -Command "Get-NetConnectionProfile | Where-Object NetworkCategory -eq 'Public' | Set-NetConnectionProfile -NetworkCategory Private"
echo  Done. The network is now Private.

:done
echo.
echo  Finished. Other computers can now open DentoSense in their browser.
pause
