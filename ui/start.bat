@echo off
rem Never pick up a python.bat or where.cmd dropped in this folder
set NoDefaultCurrentDirectoryInExePath=1
cd /d "%~dp0\.."
where python >nul 2>nul
if %errorlevel%==0 (python ui\server.py) else (py -3 ui\server.py)
pause
