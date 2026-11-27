@echo off
REM J.A.R.V.I.S. launcher (Windows)
cd /d "%~dp0"
if not exist .venv (
  echo First run: creating virtual environment...
  py -3 -m venv .venv || python -m venv .venv
  .venv\Scripts\python -m pip install -q --upgrade pip
  .venv\Scripts\python -m pip install -q -r requirements.txt
)
.venv\Scripts\python server.py %*
