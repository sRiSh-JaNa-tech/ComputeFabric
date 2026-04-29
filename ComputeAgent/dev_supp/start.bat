@echo off 
cd /d "%~dp0.."
call venv\scripts\activate.bat

set FLASK_APP=src\agent.py
set FLASK_ENV=development
flask run --reload --host=0.0.0.0 --port=5000