@echo off
title Claude Watch - close this window to stop
cd /d "%~dp0"
if not exist server.js (
  echo.
  echo   Please unpack the whole zip first: right-click it and choose "Extract All".
  echo   Then start this file from the new folder.
  echo.
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Claude Watch needs Node.js. Get it from https://nodejs.org and start this file again.
  echo.
  pause
  exit /b 1
)
node -e "require('node:sqlite')" >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Your Node.js is too old. Claude Watch needs version 22.13 or later.
  echo   Get it from https://nodejs.org and start this file again.
  echo.
  pause
  exit /b 1
)
node --disable-warning=ExperimentalWarning server.js --open
if errorlevel 1 pause
