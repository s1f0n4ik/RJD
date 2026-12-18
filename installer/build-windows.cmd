@echo off
setlocal
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe py -3.13 -m venv .venv
if not exist .venv\Scripts\python.exe goto error
.venv\Scripts\python.exe -m pip install -r requirements.txt || goto error
set "UI=--skip-ui"
if exist ui\package.json set "UI="
if not exist ui\package.json if not exist ui\dist\index.html goto error
.venv\Scripts\python.exe build.py %UI% --keep-vault || goto error
start "" "%CD%\dist"
exit /b 0
:error
echo Build failed. Check Python 3.13 and the messages above.
pause
exit /b 1
