@echo off
setlocal
cd /d "%~dp0"
title DentoSense Server - keep this window open

rem Prefer the portable Node.js bundled in the runtime folder, so nothing has to be installed.
set "NODE=%~dp0runtime\node.exe"
if exist "%NODE%" goto run

where node >nul 2>nul
if errorlevel 1 goto nonode
set "NODE=node"

:run
"%NODE%" server.js
echo.
echo  DentoSense has stopped. Close this window, or press a key to exit.
pause >nul
exit /b

:nonode
echo.
echo  Node.js was not found on this computer, and there is no runtime\node.exe in this folder.
echo  Fix: on a computer that has Node.js, run tools\make-portable.ps1 and copy the new
echo  DentoSense folder over again. Or install Node.js 22 or newer from https://nodejs.org
echo.
pause
exit /b 1
