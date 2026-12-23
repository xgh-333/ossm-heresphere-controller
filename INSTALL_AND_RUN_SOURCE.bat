@echo off
setlocal
cd /d "%~dp0"
title OSSM HereSphere V0.1.9 RC2
call npm.cmd install --no-audit --no-fund
if errorlevel 1 goto :error
call npm.cmd run check
if errorlevel 1 goto :error
call npm.cmd run start
exit /b 0
:error
echo.
echo Installation or project check failed.
pause
exit /b 1
