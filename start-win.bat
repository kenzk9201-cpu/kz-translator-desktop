@echo off
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo Installing dependencies for first launch...
  call npm install
  if errorlevel 1 (
    echo Failed to install dependencies. Please check Node.js and network connection.
    pause
    exit /b 1
  )
)

rem Launch Electron detached without keeping a black cmd window open
start "" /D "%~dp0" "%~dp0node_modules\electron\dist\electron.exe" .
exit /b 0
