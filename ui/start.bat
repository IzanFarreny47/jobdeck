@echo off
cd /d "%~dp0\.."
where python >nul 2>nul && (python ui\server.py) || (py -3 ui\server.py)
pause
