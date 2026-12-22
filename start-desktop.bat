@echo off
title Q
cd /d "%~dp0desktop"
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" .
) else (
  echo Installing Electron dependencies...
  call npm.cmd install
  start "" "node_modules\electron\dist\electron.exe" .
)
