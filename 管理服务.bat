@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
node menu.mjs
if errorlevel 1 pause
popd
