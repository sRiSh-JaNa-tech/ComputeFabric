@echo off
setlocal

echo ===============================
echo   ComputeAgent Setup Started
echo ===============================

cd /d "%~dp0"

:: -------------------------------
echo [STEP 1] Installing Git...
call gitinstaller.bat
if %errorlevel% neq 0 (
    echo Git installation failed!
    exit /b 1
)

:: -------------------------------
echo [STEP 2] Setting up Git Repo...
call SetGit.bat
if %errorlevel% neq 0 (
    echo Git setup failed!
    exit /b 1
)

:: -------------------------------
echo [STEP 3] Installing Python (Python 3.11.6)...
call pyinstaller.bat
if %errorlevel% neq 0 (
    echo Python installation failed!
    exit /b 1
)

:: -------------------------------
echo [STEP 4] Installing Cloudflare Tunnel...
call cf_ins.bat
if %errorlevel% neq 0 (
    echo Cloudflare Tunnel installation failed!
    exit /b 1
)

:: -------------------------------
echo [STEP 5] Setting up Basic Scheduler...
call sch.bat
if %errorlevel% neq 0 (
    echo Scheduler setup failed!
    exit /b 1
)

echo [STEP 6] Setting up Advanced Scheduler Service...
call Sins.bat
if %errorlevel% neq 0 (
    echo Scheduler service setup failed!
    exit /b 1
)

echo [STEP 7] Finalizing Scheduler Configuration...
call RS.bat
if %errorlevel% neq 0 (
    echo Scheduler finalization failed!
    exit /b 1
)

echo ===============================
echo   Setup Completed Successfully
echo ===============================

exit /b 0