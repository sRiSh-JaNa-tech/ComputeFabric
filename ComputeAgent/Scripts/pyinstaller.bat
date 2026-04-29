@echo off
setlocal EnableExtensions EnableDelayedExpansion

title ComputeAgent Setup (Python 3.11)

echo ==================================================
echo   ComputeAgent Environment Setup (Python 3.11)
echo ==================================================

:: -----------------------------
:: ERROR HANDLER
:: -----------------------------
:fail
echo.
echo [ERROR] %~1
echo.
pause
exit /b 1

:: -----------------------------
:: MAIN START
:: -----------------------------

:: --- STEP 1: Check winget ---
echo [STEP 1] Checking Dependencies...

winget --version >nul 2>&1
if !errorlevel! neq 0 (
    call :fail "winget not found. Install App Installer from Microsoft Store."
)

echo winget OK.

:: --- STEP 2: Locate Python 3.11 ---
echo.
echo [STEP 2] Locating Python 3.11...

set "PYTHON_EXE="

:: Try Python launcher (if exists)
py -3.11 --version >nul 2>&1
if !errorlevel! equ 0 (
    for /f "delims=" %%i in ('py -3.11 -c "import sys; print(sys.executable)"') do (
        set "PYTHON_EXE=%%i"
    )
)

:: Fallback: default install path
if not defined PYTHON_EXE (
    set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
)

:: Final check
if not exist "!PYTHON_EXE!" (
    echo Python 3.11 not found. Attempting installation...

    winget install --id Python.Python.3.11 --silent --accept-source-agreements --accept-package-agreements
    if !errorlevel! neq 0 (
        call :fail "Failed to install Python 3.11 via winget."
    )

    :: Try again after install
    if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" (
        set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
    ) else (
        call :fail "Python 3.11 installed but not found. Restart terminal and retry."
    )
)

echo Using Python:
echo !PYTHON_EXE!

:: Verify version
"!PYTHON_EXE!" --version
if !errorlevel! neq 0 (
    call :fail "Python executable is not working."
)

echo Python 3.11 is ready.

:: --- STEP 3: Locate Project Root ---
echo.
echo [STEP 3] Locating Agent Root...

pushd "%~dp0.." || call :fail "Failed to resolve script directory."
set "AGENT_ROOT=%CD%"
popd

if not exist "!AGENT_ROOT!\requirements.txt" (
    echo Expected file not found:
    echo !AGENT_ROOT!\requirements.txt
    call :fail "Invalid project structure."
)

cd /d "!AGENT_ROOT!" || call :fail "Failed to change directory."

echo Working directory: "!CD!"

:: --- STEP 4: Setup Virtual Environment ---
echo.
echo [STEP 4] Setting up Virtual Environment...

if exist "venv" (
    echo Removing existing venv...
    rmdir /s /q "venv" >nul 2>&1

    if exist "venv" (
        call :fail "'venv' folder is locked or in use."
    )
)

echo Creating virtual environment...
"!PYTHON_EXE!" -m venv venv
if !errorlevel! neq 0 (
    call :fail "Failed to create virtual environment."
)

if not exist "venv\Scripts\python.exe" (
    call :fail "venv created but python.exe missing."
)

:: --- STEP 5: Install Dependencies ---
echo.
echo [STEP 5] Installing Dependencies...

set "VENV_PY=venv\Scripts\python.exe"

echo Upgrading pip...
"!VENV_PY!" -m pip install --upgrade pip
if !errorlevel! neq 0 (
    call :fail "Failed to upgrade pip."
)

echo Installing requirements...
"!VENV_PY!" -m pip install -r requirements.txt
if !errorlevel! neq 0 (
    call :fail "Dependency installation failed."
)

:: --- SUCCESS ---
echo.
echo ==================================================
echo   Setup Completed Successfully!
echo ==================================================
echo.

pause
exit /b 0