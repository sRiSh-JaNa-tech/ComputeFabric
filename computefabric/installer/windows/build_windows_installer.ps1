<#
.SYNOPSIS
    Build a self-contained single-file Windows Setup (.exe) for ComputeFabric.

.DESCRIPTION
    Bundles:
      - Relocatable standalone Python 3.11 (python-build-standalone) + core pip packages
      - Portable Node.js 22 LTS (node.exe with built-in node:sqlite)
      - Pre-compiled comm_server (dist/ + production node_modules only)
      - ComputeFabricNotebook, ComputeAgent, computefabric_app, examples
      - Relocatable CLI wrappers (bin\computefabric.cmd, bin\cf-cloud-worker.cmd)
    Runs an isolated-PATH smoke test (no system Python or Node on PATH), then
    compiles a single-file Inno Setup wizard installer (.exe) and SHA256SUMS.txt.

.PARAMETER Version
    Override application version (defaults to version in computefabric/pyproject.toml).

.PARAMETER IncludeML
    Also preinstall the optional [ml] extras (pandas, scikit-learn, seaborn, xgboost, optuna).
    Increases installer size; off by default so users can install extras on demand via pip.

.PARAMETER SkipInstaller
    Stage and smoke-test the standalone bundle without invoking Inno Setup (ISCC.exe).

.PARAMETER SkipSmokeTest
    Skip launching the staged bundle to verify /health before compiling the installer.
#>

param(
    [string]$Version = "",
    [switch]$IncludeML,
    [switch]$SkipInstaller,
    [switch]$SkipSmokeTest
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# Pinned official upstream runtime binaries (verified SHA256)
$PythonArchiveName = "cpython-3.11.18+20261215-x86_64-pc-windows-msvc-install_only_stripped.tar.gz"
$PythonUrl         = "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.11.18%2B20261215-x86_64-pc-windows-msvc-install_only_stripped.tar.gz"
$PythonSha256      = "6d08094757f2f7a0dc7bd6f64bdbd4cab2210c4ba203344cd496b1d506c0379e"

$NodeVersion       = "v22.24.0"
$NodeArchiveName   = "node-$NodeVersion-win-x64.zip"
$NodeUrl           = "https://nodejs.org/dist/$NodeVersion/$NodeArchiveName"
$NodeSha256        = "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"

$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppRepoRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
$BuildRoot   = Join-Path $AppRepoRoot "build"
$CacheDir    = Join-Path $BuildRoot "installer-cache"
$StageDir    = Join-Path $BuildRoot "windows-stage"
$DistDir     = Join-Path $AppRepoRoot "dist"
$IssPath     = Join-Path $ScriptDir "ComputeFabric.iss"

function Write-Step([string]$Msg) {
    Write-Host ""
    Write-Host "==> $Msg" -ForegroundColor Cyan
}

function Ensure-Download([string]$Url, [string]$DestPath, [string]$ExpectedSha256) {
    if (Test-Path $DestPath) {
        $existingHash = (Get-FileHash -Path $DestPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($existingHash -eq $ExpectedSha256.ToLowerInvariant()) {
            Write-Host "    Using cached $(Split-Path -Leaf $DestPath)" -ForegroundColor DarkGray
            return
        }
        Write-Host "    Cached file hash mismatch; re-downloading..." -ForegroundColor Yellow
        Remove-Item -Force $DestPath
    }

    Write-Host "    Downloading $Url"
    $tmp = "$DestPath.tmp"
    if (Test-Path $tmp) { Remove-Item -Force $tmp }
    $ProgressPreference = "SilentlyContinue"
    Invoke-WebRequest -Uri $Url -OutFile $tmp -UseBasicParsing
    $ProgressPreference = "Continue"

    $actualHash = (Get-FileHash -Path $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $ExpectedSha256.ToLowerInvariant()) {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        throw "SHA256 verification failed for $Url`nExpected: $ExpectedSha256`nActual:   $actualHash"
    }
    Move-Item -Force $tmp $DestPath
}

function Copy-CleanTree([string]$Source, [string]$Destination, [string[]]$ExcludeDirs = @(), [string[]]$ExcludeFiles = @()) {
    New-Item -ItemType Directory -Force -Path $Destination | Out-Null
    $rcArgs = @($Source, $Destination, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NC", "/NS", "/NP")
    if ($ExcludeDirs.Count -gt 0) {
        $rcArgs += "/XD"
        $rcArgs += $ExcludeDirs
    }
    if ($ExcludeFiles.Count -gt 0) {
        $rcArgs += "/XF"
        $rcArgs += $ExcludeFiles
    }
    & robocopy.exe @rcArgs | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed copying $Source -> $Destination (exit code $LASTEXITCODE)"
    }
}

function Find-Iscc {
    $cmd = Get-Command "ISCC.exe" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
        "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe"
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    return $null
}

# 1. Resolve version from pyproject.toml if not passed
if (-not $Version) {
    $pyproject = Get-Content (Join-Path $AppRepoRoot "pyproject.toml") -Raw
    if ($pyproject -match '(?m)^version\s*=\s*"([^"]+)"') {
        $Version = $Matches[1]
    } else {
        $Version = "0.2.0"
    }
}
Write-Step "Building ComputeFabric v$Version self-contained Windows bundle"

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

# 2. Download & verify standalone Python + portable Node.js
Write-Step "Downloading verified standalone runtimes"
$PythonArchive = Join-Path $CacheDir $PythonArchiveName
$NodeArchive   = Join-Path $CacheDir $NodeArchiveName
Ensure-Download -Url $PythonUrl -DestPath $PythonArchive -ExpectedSha256 $PythonSha256
Ensure-Download -Url $NodeUrl   -DestPath $NodeArchive   -ExpectedSha256 $NodeSha256

# 3. Reset stage directory
Write-Step "Preparing staging directory ($StageDir)"
if (Test-Path $StageDir) {
    Remove-Item -Recurse -Force $StageDir
}
$RuntimeDir       = Join-Path $StageDir "runtime"
$BundledPyDir     = Join-Path $RuntimeDir "python"
$BundledNodeDir   = Join-Path $RuntimeDir "node"
$StageAppDir      = Join-Path $StageDir "app"
$StageBinDir      = Join-Path $StageDir "bin"

New-Item -ItemType Directory -Force -Path $RuntimeDir, $BundledNodeDir, $StageAppDir, $StageBinDir | Out-Null

# 4. Extract standalone Python 3.11
Write-Step "Extracting standalone Python 3.11"
& tar.exe -xzf $PythonArchive -C $RuntimeDir
if ($LASTEXITCODE -ne 0) { throw "Failed to extract $PythonArchive" }
$BundledPython = Join-Path $BundledPyDir "python.exe"
if (-not (Test-Path $BundledPython)) {
    throw "Expected bundled python.exe not found at $BundledPython"
}

# 5. Extract portable Node.js 22 LTS (only node.exe + LICENSE needed)
Write-Step "Extracting portable Node.js $NodeVersion"
$NodeTemp = Join-Path $BuildRoot "node-extract-tmp"
if (Test-Path $NodeTemp) { Remove-Item -Recurse -Force $NodeTemp }
Expand-Archive -Path $NodeArchive -DestinationPath $NodeTemp -Force
$NodeRoot = Join-Path $NodeTemp "node-$NodeVersion-win-x64"
Copy-Item -Path (Join-Path $NodeRoot "node.exe") -Destination (Join-Path $BundledNodeDir "node.exe") -Force
if (Test-Path (Join-Path $NodeRoot "LICENSE")) {
    Copy-Item -Path (Join-Path $NodeRoot "LICENSE") -Destination (Join-Path $BundledNodeDir "LICENSE") -Force
}
Remove-Item -Recurse -Force $NodeTemp

# 6. Build CommServer TypeScript and stage production-only node_modules
Write-Step "Building comm_server and staging production dependencies"
$SrcCommDir   = Join-Path $AppRepoRoot "comm_server"
$StageCommDir = Join-Path $StageAppDir "comm_server"
New-Item -ItemType Directory -Force -Path $StageCommDir | Out-Null

$npmCmd = Get-Command "npm.cmd" -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command "npm" -ErrorAction SilentlyContinue }
if (-not $npmCmd) { throw "npm is required on the build machine to compile comm_server." }

Push-Location $SrcCommDir
try {
    & $npmCmd.Source ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed in comm_server" }
    & $npmCmd.Source run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed in comm_server" }
} finally {
    Pop-Location
}

Copy-CleanTree -Source (Join-Path $SrcCommDir "dist") -Destination (Join-Path $StageCommDir "dist") -ExcludeFiles @("*.map")
Copy-Item -Path (Join-Path $SrcCommDir "package.json") -Destination $StageCommDir -Force
Copy-Item -Path (Join-Path $SrcCommDir "package-lock.json") -Destination $StageCommDir -Force

Push-Location $StageCommDir
try {
    & $npmCmd.Source ci --omit=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm ci --omit=dev failed in staged comm_server" }
} finally {
    Pop-Location
}

# 7. Stage Python application source (Notebook, ComputeAgent, computefabric_app, examples)
Write-Step "Staging ComputeFabric application files"
Copy-CleanTree -Source (Join-Path $AppRepoRoot "ComputeFabricNotebook") `
               -Destination (Join-Path $StageAppDir "ComputeFabricNotebook") `
               -ExcludeDirs @("__pycache__", "tests") `
               -ExcludeFiles @("*.pyc", ".dockerignore", "Dockerfile")

Copy-CleanTree -Source (Join-Path $AppRepoRoot "ComputeAgent\src") `
               -Destination (Join-Path $StageAppDir "ComputeAgent\src") `
               -ExcludeDirs @("__pycache__") `
               -ExcludeFiles @("*.pyc")

Copy-CleanTree -Source (Join-Path $AppRepoRoot "computefabric_app") `
               -Destination (Join-Path $StageAppDir "computefabric_app") `
               -ExcludeDirs @("__pycache__") `
               -ExcludeFiles @("*.pyc")

if (Test-Path (Join-Path $AppRepoRoot "examples")) {
    Copy-CleanTree -Source (Join-Path $AppRepoRoot "examples") `
                   -Destination (Join-Path $StageAppDir "examples") `
                   -ExcludeDirs @("__pycache__", ".ipynb_checkpoints")
}

foreach ($f in @("LICENSE", "README.md", "pyproject.toml")) {
    $srcFile = Join-Path $AppRepoRoot $f
    if (Test-Path $srcFile) {
        Copy-Item -Path $srcFile -Destination $StageAppDir -Force
    }
}

# 8. Install ComputeFabric and its Python dependencies into bundled Python
Write-Step "Installing Python dependencies into bundled runtime"
$InstallTarget = if ($IncludeML) { "${StageAppDir}[ml]" } else { $StageAppDir }
& $BundledPython -m pip install --no-cache-dir --no-warn-script-location $InstallTarget
if ($LASTEXITCODE -ne 0) { throw "pip install failed inside bundled Python" }

# Replace hardcoded build-machine .exe shims in runtime\python\Scripts with relocatable .cmd wrappers
# for pip so `!pip install` inside notebook cells and terminals works from any install directory.
$ScriptsDir = Join-Path $BundledPyDir "Scripts"
if (Test-Path $ScriptsDir) {
    Get-ChildItem -Path $ScriptsDir -Filter "*.exe" -ErrorAction SilentlyContinue | Remove-Item -Force
    $pipCmdBody = "@echo off`r`n`"%~dp0..\python.exe`" -m pip %*`r`n"
    Set-Content -Path (Join-Path $ScriptsDir "pip.cmd")  -Value $pipCmdBody -Encoding ASCII
    Set-Content -Path (Join-Path $ScriptsDir "pip3.cmd") -Value $pipCmdBody -Encoding ASCII
}

# 9. Create relocatable CLI wrappers in bin\
Write-Step "Creating relocatable CLI wrappers"
$cfCmd = @"
@echo off
setlocal
set "CF_INSTALL_ROOT=%~dp0.."
set "CF_APP_HOME=%CF_INSTALL_ROOT%\app"
set "CF_NODE_BIN=%CF_INSTALL_ROOT%\runtime\node\node.exe"
set "CF_PYTHON_BIN=%CF_INSTALL_ROOT%\runtime\python\python.exe"
"%CF_PYTHON_BIN%" -m computefabric_app %*
exit /b %ERRORLEVEL%
"@
Set-Content -Path (Join-Path $StageBinDir "computefabric.cmd") -Value $cfCmd -Encoding ASCII

$workerCmd = @"
@echo off
setlocal
set "CF_INSTALL_ROOT=%~dp0.."
set "CF_APP_HOME=%CF_INSTALL_ROOT%\app"
set "CF_PYTHON_BIN=%CF_INSTALL_ROOT%\runtime\python\python.exe"
"%CF_PYTHON_BIN%" -m computefabric_cloud.cli %*
exit /b %ERRORLEVEL%
"@
Set-Content -Path (Join-Path $StageBinDir "cf-cloud-worker.cmd") -Value $workerCmd -Encoding ASCII

# Strip unneeded debug symbols & package tests to shrink installer size
Get-ChildItem -Path $BundledPyDir -Recurse -Filter "*.pdb" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

$StageSizeMB = [math]::Round(((Get-ChildItem -Path $StageDir -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB), 1)
Write-Host "    Staged uncompressed size: $StageSizeMB MB" -ForegroundColor Green

# 10. Smoke-test the self-contained bundle with an isolated PATH (no system Python or Node)
if (-not $SkipSmokeTest) {
    Write-Step "Smoke-testing standalone bundle with isolated PATH (no system Python/Node)"
    $TmpData = Join-Path $env:TEMP ("cf_smoke_data_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    $TmpWs   = Join-Path $env:TEMP ("cf_smoke_ws_" + [guid]::NewGuid().ToString("N").Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $TmpData, $TmpWs | Out-Null

    $origPath = $env:PATH
    $origData = $env:CF_DATA_DIR
    $origWs   = $env:CF_WORKSPACE_DIR
    $origHome = $env:CF_APP_HOME
    $origNode = $env:CF_NODE_BIN
    try {
        $env:PATH             = "$env:SystemRoot\System32;$env:SystemRoot"
        $env:CF_DATA_DIR      = $TmpData
        $env:CF_WORKSPACE_DIR = $TmpWs
        $env:CF_APP_HOME      = ""
        $env:CF_NODE_BIN      = ""

        $SmokePort = 19880
        & $BundledPython -m computefabric_app start --no-browser --port $SmokePort --workspace $TmpWs
        if ($LASTEXITCODE -ne 0) { throw "Smoke test: bundled launcher failed to start" }

        $health = Invoke-WebRequest -Uri "http://127.0.0.1:$SmokePort/health" -UseBasicParsing -TimeoutSec 10
        if ($health.StatusCode -ne 200) { throw "Smoke test: /health returned $($health.StatusCode)" }

        $homeResp = Invoke-WebRequest -Uri "http://127.0.0.1:$SmokePort/" -UseBasicParsing -TimeoutSec 10
        if ($homeResp.Content -notmatch "ComputeFabric") { throw "Smoke test: / did not serve ComputeFabric UI" }

        & $BundledPython -m computefabric_app stop
        if ($LASTEXITCODE -ne 0) { throw "Smoke test: bundled launcher failed to stop" }

        Write-Host "    Smoke test PASSED (zero system Python/Node on PATH)" -ForegroundColor Green
    } finally {
        & $BundledPython -m computefabric_app stop 2>$null | Out-Null
        $env:PATH             = $origPath
        $env:CF_DATA_DIR      = $origData
        $env:CF_WORKSPACE_DIR = $origWs
        $env:CF_APP_HOME      = $origHome
        $env:CF_NODE_BIN      = $origNode
        Start-Sleep -Milliseconds 400
        Remove-Item -Recurse -Force $TmpData, $TmpWs -ErrorAction SilentlyContinue
    }
}

# 11. Compile Inno Setup single-file .exe
if ($SkipInstaller) {
    Write-Step "SkipInstaller set — standalone bundle is ready at: $StageDir"
    exit 0
}

Write-Step "Compiling single-file Windows Setup (.exe) with Inno Setup"
$Iscc = Find-Iscc
if (-not $Iscc) {
    throw @"
Inno Setup 6 (ISCC.exe) was not found.
Install Inno Setup 6 via:
  winget install JRSoftware.InnoSetup
or:
  choco install innosetup
Then re-run this script (cached downloads will be reused automatically).
"@
}

$StableBaseName = "ComputeFabric-Setup-win-x64"
& $Iscc `
    "/DMyAppVersion=$Version" `
    "/DStageDir=$StageDir" `
    "/DOutputDir=$DistDir" `
    "/DOutputBaseName=$StableBaseName" `
    $IssPath
if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed (exit code $LASTEXITCODE)" }

$StableExe    = Join-Path $DistDir "$StableBaseName.exe"
$VersionedExe = Join-Path $DistDir "ComputeFabric-Setup-$Version-win-x64.exe"
Copy-Item -Path $StableExe -Destination $VersionedExe -Force

# Generate SHA256SUMS.txt
$StableHash    = (Get-FileHash -Path $StableExe -Algorithm SHA256).Hash.ToLowerInvariant()
$VersionedHash = (Get-FileHash -Path $VersionedExe -Algorithm SHA256).Hash.ToLowerInvariant()
$ShaLines = @(
    "$StableHash  $(Split-Path -Leaf $StableExe)",
    "$VersionedHash  $(Split-Path -Leaf $VersionedExe)"
)
Set-Content -Path (Join-Path $DistDir "SHA256SUMS.txt") -Value ($ShaLines -join "`n") -Encoding ASCII

$ExeSizeMB = [math]::Round(((Get-Item $StableExe).Length / 1MB), 1)
Write-Step "Done! Single-file Windows Setup built successfully:"
Write-Host "    Stable:    $StableExe ($ExeSizeMB MB)" -ForegroundColor Green
Write-Host "    Versioned: $VersionedExe" -ForegroundColor Green
Write-Host "    Checksums: $(Join-Path $DistDir 'SHA256SUMS.txt')" -ForegroundColor Green
