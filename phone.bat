@echo off
title Claude Watch on your phone
set "TS=%ProgramFiles%\Tailscale\tailscale.exe"
if not exist "%TS%" (
  echo.
  echo   Tailscale is not installed on this computer. Get it from https://tailscale.com/download
  echo.
  pause
  exit /b 1
)
echo.
echo   Claude Watch on your phone
echo.
echo   1 = turn it on
echo   2 = turn it off
echo   3 = change nothing
echo.
choice /c 123 /n /m "  Press 1, 2 or 3: "
if errorlevel 3 exit /b 0
if errorlevel 2 goto off
echo.
"%TS%" serve --bg 4317
if errorlevel 1 goto failed
echo.
echo   It is on. On your phone:
echo     1. Install the Tailscale app and sign in with the same account as on this computer.
echo     2. Open the https address shown above.
echo   Only you can open it. Claude Watch must be running on this computer.
echo.
pause
exit /b 0
:off
echo.
"%TS%" serve --https=443 off
if errorlevel 1 goto failed
echo   It is off. Your phone cannot open Claude Watch any more.
echo.
pause
exit /b 0
:failed
echo.
echo   Tailscale could not do that. Its message is above.
echo.
pause
exit /b 1
