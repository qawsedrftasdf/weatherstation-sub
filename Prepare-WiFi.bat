@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File "%~dp0tools\prepare-wifi.ps1"
if errorlevel 1 pause
