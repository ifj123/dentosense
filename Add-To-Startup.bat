@echo off
rem Run on the SERVER computer: DentoSense will start by itself (minimised) whenever this user logs in.
set "TARGET=%~dp0Start DentoSense.bat"
set "LINK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\DentoSense Server.lnk"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK); $s.TargetPath=$env:TARGET; $s.WorkingDirectory='%~dp0'; $s.WindowStyle=7; $s.Save()"
if exist "%LINK%" (
  echo DentoSense will now start automatically when you log in to Windows.
  echo To undo, delete: %LINK%
) else (
  echo Could not create the startup shortcut.
)
pause
