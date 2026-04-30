@echo off
setlocal EnableDelayedExpansion

title ComputeFabric - Startup

:: Resolve absolute project root (one level up from tests\)
pushd "%~dp0.."
set "ROOT=%CD%"
popd

echo ==================================================
echo   ComputeFabric - Starting All Services
echo ==================================================
echo   Project Root: %ROOT%
echo.

:: ── 1. ComputeAgent ──────────────────────────────────
echo [1/3] Launching ComputeAgent...
if not exist "%ROOT%\ComputeAgent\venv\Scripts\activate.bat" (
    echo [ERROR] ComputeAgent venv not found. Run proj_setup.bat first.
) else (
    start "ComputeAgent" /D "%ROOT%\ComputeAgent" cmd /k "title ComputeAgent && call venv\Scripts\activate && py src\agent.py"
    echo   + ComputeAgent window opened.
)
echo.

:: ── 2. comm_server ───────────────────────────────────
echo [2/3] Launching comm_server...
if not exist "%ROOT%\comm_server\dist\index.js" (
    echo [ERROR] comm_server dist not found. Run proj_setup.bat first.
) else (
    start "comm_server" /D "%ROOT%\comm_server" cmd /k "title comm_server && node dist\index.js"
    echo   + comm_server window opened.
)
echo.

:: ── 2b. Tunnel + Registration ────────────────────────
echo [2b] Launching Tunnel ^& Registration (start.bat)...
if not exist "%ROOT%\comm_server\src\Scripts\start.bat" (
    echo [ERROR] comm_server\src\Scripts\start.bat not found.
) else (
    start "CF Tunnel" /D "%ROOT%\comm_server\src\Scripts" cmd /k "title CF Tunnel ^& Registration && start.bat"
    echo   + Tunnel ^& Registration window opened.
)
echo.

:: ── 3. ComputeFabricNotebook ─────────────────────────
echo [3/3] Launching ComputeFabricNotebook...
if not exist "%ROOT%\ComputeFabricNotebook\venv\Scripts\activate.bat" (
    echo [ERROR] ComputeFabricNotebook venv not found. Run proj_setup.bat first.
) else (
    start "ComputeFabricNotebook" /D "%ROOT%\ComputeFabricNotebook" cmd /k "title ComputeFabricNotebook && call venv\Scripts\activate && py main.py"
    echo   + ComputeFabricNotebook window opened.
)
echo.

echo ==================================================
echo   All services launched in separate windows.
echo   Close each window individually to stop a service.
echo ==================================================
echo.
pause
endlocal