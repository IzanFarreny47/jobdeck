@echo off
rem Starts Jobdeck without a console window. It ends when you close its last browser tab.
rem To see messages, run "python ui\server.py" in a terminal instead.
rem Never pick up a program dropped in this folder
set NoDefaultCurrentDirectoryInExePath=1
cd /d "%~dp0\.."
for %%x in (pythonw.exe pyw.exe) do for /f "delims=" %%p in ('%SystemRoot%\System32\where.exe $PATH:%%x 2^>nul') do (
  start "" "%%p" ui\server.py --close-with-tab
  exit /b
)
echo Python 3 was not found. Install it from https://www.python.org and try again.
pause
