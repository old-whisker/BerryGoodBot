@echo off
rem Double-click to put your library back from a backup.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restore.ps1" %*
pause
