@echo off
setlocal EnableExtensions EnableDelayedExpansion

title ComputeAgent Setup (Python 3.11)

echo ==================================================
echo   ComputeAgent Environment Setup (Python 3.11)
echo ==================================================

:: -----------------------------
:: ERROR HANDLER
:: -----------------------------
goto :main

:fail
echo.
echo [ERROR] %~1
echo.
exit /b 1

:: -----------------------------
:: MAIN START
:: -----------------------------
:main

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

:: 1. Try Python launcher for any version < 3.12 and >= 3.8
py -3 -c "import sys; exit(0 if (3,8) <= sys.version_info < (3,12) else 1)" >nul 2>&1
if !errorlevel! equ 0 (
    for /f "delims=" %%i in ('py -3 -c "import sys; print(sys.executable)"') do set "PYTHON_EXE=%%i"
    echo Found valid Python ^< 3.12 via launcher.
)

:: 2. If not found, try specifically 3.11 via launcher
if not defined PYTHON_EXE (
    py -3.11 --version >nul 2>&1
    if !errorlevel! equ 0 (
        for /f "delims=" %%i in ('py -3.11 -c "import sys; print(sys.executable)"') do set "PYTHON_EXE=%%i"
        echo Found Python 3.11 via launcher.
    )
)

:: 3. Fallback: default install path for 3.11
if not defined PYTHON_EXE (
    if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" (
        set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
        echo Found Python 3.11 in default path.
    )
)

:: 4. Final check - Install if not found
if not defined PYTHON_EXE (
    echo No valid Python ^< 3.12 found. Attempting installation of 3.11.6...

    winget install --id Python.Python.3.11 --version 3.11.6 --silent --accept-source-agreements --accept-package-agreements
    if !errorlevel! neq 0 (
        call :fail "Failed to install Python 3.11.6 via winget."
    )

    :: Try again after install
    if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" (
        set "PYTHON_EXE=%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
    ) else (
        call :fail "Python 3.11.6 installed but not found. Restart terminal and retry."
    )
)

echo Using Python:
echo !PYTHON_EXE!

:: Verify version
"!PYTHON_EXE!" --version
if !errorlevel! neq 0 (
    call :fail "Python executable is not working."
)

"!PYTHON_EXE!" -c "import sys; exit(0 if sys.version_info < (3,12) else 1)"
if !errorlevel! neq 0 (
    for /f "delims=" %%v in ('"!PYTHON_EXE!" -c "import platform; print(platform.python_version())"') do set "FINAL_VER=%%v"
    call :fail "Critical Error: Python executable resolved to !FINAL_VER! which is >= 3.12! ComputeAgent requires < 3.12."
)

echo Python is ready and verified (^< 3.12).

:: --- STEP 3: Locate Project Root ---
echo.
echo [STEP 3] Locating Agent Root...

set "AGENT_ROOT=%~dp0Agent"

if not exist "!AGENT_ROOT!\requirements.txt" (
    echo Expected file not found:
    echo !AGENT_ROOT!\requirements.txt
    call :fail "Invalid project structure. The 'Agent' folder must contain requirements.txt"
)

cd /d "!AGENT_ROOT!" || call :fail "Failed to change directory to Agent folder."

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

exit /b 0