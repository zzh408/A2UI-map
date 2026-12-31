@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>&1
if errorlevel 1 goto :neednode
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 15) ? 0 : 1)"
if errorlevel 1 goto :neednode
if not exist ".env" copy /y ".env.example" ".env" >nul
if /I "%~1"=="--no-open" (
  node server.mjs
) else if /I "%~1"=="--stop" (
  node server.mjs --stop
) else if /I "%~1"=="--check" (
  node server.mjs --check
) else (
  node server.mjs --open
)
if errorlevel 1 pause
exit /b
:neednode
echo Please install Node.js 22.15 or newer from https://nodejs.org/ then reopen start.cmd
pause
exit /b 1

