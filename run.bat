@echo off
rem SC2 miniature. Keeps the bridge running (see supervisor.py); edit control.json to change what it plays.
cd /d "%~dp0"
where py >nul 2>nul && (set PY=py -3) || (set PY=python)
if not exist .venv (
  echo Creating Python environment...
  %PY% -m venv .venv || (echo Python 3.10+ is required: https://www.python.org/downloads/ & pause & exit /b 1)
)
call .venv\Scripts\activate.bat
python -m pip install -q -r requirements.txt
if not exist control.json echo {"args": []}> control.json
start "" http://localhost:8080
python supervisor.py
pause
