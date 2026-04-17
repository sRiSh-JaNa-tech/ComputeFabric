@echo off
setlocal EnableDelayedExpansion

title ComputeFabric - Project Setup

echo ==================================================
echo   ComputeFabric Master Setup Orchestrator
echo ==================================================
echo.

:: --- PRE-FLIGHT CHECKS ---
echo [CHECK] Validating Environment...

py -3.11 --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Python 3.11 is not found! Please install it first.
    pause
    exit /b 1
)
echo   + Python 3.11 Found.

node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not found! Please install it first.
    pause
    exit /b 1
)
echo   + Node.js Found.
echo.

:: --- COMPUTE AGENT ---
echo [PHASE 1] Setting up ComputeAgent...
pushd "%~dp0ComputeAgent"
if exist venv (
    echo   + Using existing venv...
) else (
    echo   + Creating new virtual environment...
    py -3.11 -m venv venv
)
call venv\Scripts\activate
echo   + Installing requirements...
pip install -r requirements.txt
if %errorlevel% neq 0 (
    echo [ERROR] Failed to install ComputeAgent requirements.
    set AGENT_STATUS=FAILED
) else (
    set AGENT_STATUS=SUCCESS
)
call deactivate
popd
echo.

:: --- COMM SERVER ---
echo [PHASE 2] Setting up Comm Server...
pushd "%~dp0comm_server"
if exist node_modules (
    echo   + node_modules exists, running npm install for updates...
)
call npm install --no-audit --no-fund
if %errorlevel% neq 0 (
    echo [ERROR] npm install failed for comm_server.
    set COMM_STATUS=FAILED
) else (
    echo   + Building comm_server...
    call npm run build
    if %errorlevel% neq 0 (
        echo [ERROR] npm build failed for comm_server.
        set COMM_STATUS=FAILED
    ) else (
        set COMM_STATUS=SUCCESS
    )
)
popd
echo.

:: --- RE SERVER ---
echo [PHASE 3] Setting up RE Server...
pushd "%~dp0re_server"
call npm install --no-audit --no-fund
if %errorlevel% neq 0 (
    echo [ERROR] npm install failed for re_server.
    set RE_STATUS=FAILED
) else (
    echo   + Building re_server...
    call npm run build
    if %errorlevel% neq 0 (
        echo [ERROR] npm build failed for re_server.
        set RE_STATUS=FAILED
    ) else (
        set RE_STATUS=SUCCESS
    )
)
popd
echo.

:: --- NOTEBOOK ---
echo [PHASE 4] Setting up Notebook...
pushd "%~dp0ComputeFabricNotebook"
if exist venv (
    echo   + Using existing venv...
) else (
    echo   + Creating new virtual environment...
    py -3.11 -m venv venv
)
call venv\Scripts\activate
echo   + Installing requirements...
pip install -r requirements.txt
if %errorlevel% neq 0 (
    echo [ERROR] Failed to install Notebook requirements.
    set NOTEBOOK_STATUS=FAILED
) else (
    set NOTEBOOK_STATUS=SUCCESS
)
call deactivate
popd
echo.

:: --- SUMMARY ---
echo ==================================================
echo   SETUP COMPLETE - SUMMARY REPORT
echo ==================================================
echo.
echo   [AGENT]    : %AGENT_STATUS%
echo   [COMM SRV] : %COMM_STATUS%
echo   [RE SRV]   : %RE_STATUS%
echo   [NOTEBOOK] : %NOTEBOOK_STATUS%
echo.
echo ==================================================

if "%AGENT_STATUS%"=="FAILED" set EXIT_CODE=1
if "%COMM_STATUS%"=="FAILED" set EXIT_CODE=1
if "%RE_STATUS%"=="FAILED" set EXIT_CODE=1
if "%NOTEBOOK_STATUS%"=="FAILED" set EXIT_CODE=1

if defined EXIT_CODE (
    echo [WARNING] One or more components failed to setup. 
    echo Please check the logs above.
) else (
    echo [SUCCESS] All components are ready!
)

echo.
pause