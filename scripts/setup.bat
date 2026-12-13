@echo off
rem Thin shim for FocusBlock one-time setup. Delegates all logic to setup.ps1.
title FocusBlock Setup
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
if %ERRORLEVEL% neq 0 (
    echo.
    echo Setup encountered an error.
    pause
)
exit /b %ERRORLEVEL%
