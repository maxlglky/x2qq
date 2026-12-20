@echo off
chcp 65001 >nul
title x2qq
cd /d "%~dp0"
if not exist logs mkdir logs
if exist .stop del /q .stop >nul 2>&1
if not defined PROXY_PORT set "PROXY_PORT=17899"
if not defined PROXY_CONTROLLER_PORT set "PROXY_CONTROLLER_PORT=17898"
node scripts\prepare-local-proxy.mjs
if not defined CLASH_EXE set "CLASH_EXE=C:\Program Files\ClashForWindows\resources\static\files\win\x64\clash-win64.exe"
if exist ".proxy\config.yaml" if exist "%CLASH_EXE%" (
  powershell -NoProfile -Command "$p = Get-NetTCPConnection -LocalPort %PROXY_PORT% -State Listen -ErrorAction SilentlyContinue; $c = Get-NetTCPConnection -LocalPort %PROXY_CONTROLLER_PORT% -State Listen -ErrorAction SilentlyContinue; if ($p -and -not $c) { $p | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300; $p = $null }; if (-not $p) { Start-Process -WindowStyle Hidden -FilePath '%CLASH_EXE%' -ArgumentList '-d','.proxy','-f','.proxy\config.yaml'; exit 10 }"
  if errorlevel 10 node scripts\prepare-local-proxy.mjs --apply-selected
)
echo.
echo  ============================================
echo   x2qq  X -> QQ forwarder
echo   logs: logs\run-YYYY-MM-DD.log
echo   stop: run stop.cmd or close this window
echo  ============================================
echo.
:loop
node src\main.js run
set "CODE=%errorlevel%"
if exist .stop (
  del /q .stop >nul 2>&1
  echo [x2qq] stopped by stop.cmd
  goto end
)
if "%CODE%"=="2" (
  echo [x2qq] another instance is already running, exiting.
  goto end
)
echo [x2qq] node exited with code %CODE%, restarting in 5s...
timeout /t 5 /nobreak >nul
goto loop
:end
echo.
pause
