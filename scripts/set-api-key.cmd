@echo off
rem Update the API key MBA reads on Windows. Double-click, or: scripts\set-api-key.cmd [VARIABLE_NAME]
setlocal
set "NAME=%~1"
if "%NAME%"=="" set "NAME=ANTHROPIC_API_KEY"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0set-api-key.ps1" -Name "%NAME%"
pause
