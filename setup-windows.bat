@echo off
rem Weather station - Windows setup. Double-click to run.
rem Runs tools\setup-windows.ps1 without changing the PC's PowerShell policy.
rem Options are passed through, e.g.:  setup-windows.bat -SkipDriver
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup-windows.ps1" %*
echo.
pause
