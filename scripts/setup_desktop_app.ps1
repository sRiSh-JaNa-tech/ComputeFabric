# One-click installer for ComputeFabric Notebook Desktop Icon (Windows)
$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

Write-Host "Setting up ComputeFabric Notebook desktop application..." -ForegroundColor Cyan

if (-not (Test-Path (Join-Path $RepoRoot "comm_server\dist\index.js"))) {
    Write-Host "Building comm_server..." -ForegroundColor Yellow
    Push-Location (Join-Path $RepoRoot "comm_server")
    npm.cmd install
    npm.cmd run build
    Pop-Location
}

Push-Location $RepoRoot
python -m computefabric_app install-icon
Pop-Location

Write-Host "Done! Double-click 'ComputeFabric Notebook' on your Desktop to launch in Chrome." -ForegroundColor Green
