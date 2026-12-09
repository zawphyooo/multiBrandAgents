@echo off
rem Start MultiBrand Agents on Windows. Double-click or run: start.cmd
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required: https://nodejs.org/
  pause
  exit /b 1
)
for /f "usebackq" %%v in (`node -p "process.versions.node.split('.')[0]"`) do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 24 (
  echo Node.js 24 or newer is required.
  node --version
  pause
  exit /b 1
)
node src\server.js %*
if errorlevel 1 pause
