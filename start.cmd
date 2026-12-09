@echo off
rem Start MultiBrand Agents on Windows. Double-click or run: start.cmd
rem Opens the single-use sign-in link in your default browser; set MBA_NO_BROWSER=1 to skip that.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 or newer is required: https://nodejs.org/
  pause
  exit /b 1
)
set NODE_MAJOR=0
for /f "usebackq" %%v in (`node -p "process.versions.node.split('.')[0]"`) do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 24 (
  echo Node.js 24 or newer is required: https://nodejs.org/
  node --version
  pause
  exit /b 1
)
set "MBA_GIT="
where git >nul 2>nul && set MBA_GIT=1
if exist "%ProgramFiles%\Git\cmd\git.exe" set MBA_GIT=1
if not defined MBA_GIT echo Note: git was not found. Planning works without it; implementation runs and the git history panel need git.
if not "%MBA_NO_BROWSER%"=="1" set MBA_OPEN_BROWSER=1
node src\server.js %*
if errorlevel 1 pause
