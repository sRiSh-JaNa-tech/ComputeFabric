# ==============================================================================
#   PYTHON SCORCHED EARTH CLEANUP TOOL
#   Target: Python 3.11 and 3.14 (All components and UpgradeCodes)
# ==============================================================================
#   MUST BE RUN AS ADMINISTRATOR.
# ==============================================================================

$ErrorActionPreference = "SilentlyContinue"

Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "   Python Definitive Cleanup Script" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Target Product Names
$targets = @("Python 3.11", "Python 3.14")

# 2. Find all Product GUIDs in UserData
Write-Host "[1/3] Searching Installer Database..." -ForegroundColor Yellow
$packedGuids = @()
$userDataPath = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData"
$users = Get-ChildItem $userDataPath

foreach ($user in $users) {
    if ($user.Name -match "S-1-5-21|S-1-5-18") {
        $productsPath = "$($user.PSPath)\Products"
        if (Test-Path $productsPath) {
            $products = Get-ChildItem $productsPath
            foreach ($prod in $products) {
                $propPath = "$($prod.PSPath)\InstallProperties"
                if (Test-Path $propPath) {
                    $displayName = Get-ItemProperty -Path $propPath -Name "DisplayName" | Select-Object -ExpandProperty DisplayName
                    foreach ($target in $targets) {
                        if ($displayName -like "*$target*") {
                            $guid = $prod.PSChildName
                            $packedGuids += $guid
                            Write-Host "  + Found: $displayName ($guid)" -ForegroundColor Green
                        }
                    }
                }
            }
        }
    }
}

$packedGuids = $packedGuids | Select-Object -Unique

if ($packedGuids.Count -eq 0) {
    Write-Host "  ! No ghost entries found in UserData. Checking UpgradeCodes..." -ForegroundColor Gray
}

# 3. Find associated Upgrade Codes
Write-Host "[2/3] Searching Upgrade Codes..." -ForegroundColor Yellow
$upgradeCodes = @()
$upgradePath = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UpgradeCodes"
if (Test-Path $upgradePath) {
    $codes = Get-ChildItem $upgradePath
    foreach ($code in $codes) {
        $found = $false
        foreach ($pg in $packedGuids) {
            if (Get-ItemProperty -Path $code.PSPath -Name $pg) {
                $found = $true
            }
        }
        # Also check by searching for the "3.11" or "3.14" pattern in names if we haven't found guids yet? 
        # Actually, if we have packedGuids, we delete the codes that reference them.
        if ($found) {
            $upgradeCodes += $code.PSChildName
            Write-Host "  + Found UpgradeCode: $($code.PSChildName)" -ForegroundColor Green
        }
    }
}

# 4. Perform Deletion
Write-Host "[3/3] Performing Surgical Deletion..." -ForegroundColor Red
foreach ($pg in $packedGuids) {
    # Delete from UserData (All Users)
    foreach ($user in $users) {
        $path = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UserData\$($user.PSChildName)\Products\$pg"
        if (Test-Path $path) {
            Remove-Item -Path $path -Recurse -Force
            Write-Host "  - Removed Product $pg from UserData\$($user.PSChildName)"
        }
    }
    # Delete from HKCR Installer
    $path = "HKCR:\Installer\Products\$pg"
    if (Test-Path $path) {
        Remove-Item -Path $path -Recurse -Force
        Write-Host "  - Removed Product $pg from HKCR"
    }
    # Delete from HKCU
    $path = "HKCU:\Software\Microsoft\Installer\Products\$pg"
    if (Test-Path $path) {
        Remove-Item -Path $path -Recurse -Force
        Write-Host "  - Removed Product $pg from HKCU"
    }
}

foreach ($uc in $upgradeCodes) {
    $path = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Installer\UpgradeCodes\$uc"
    if (Test-Path $path) {
        Remove-Item -Path $path -Recurse -Force
        Write-Host "  - Removed UpgradeCode $uc from HKLM"
    }
}

# 5. Clean up old Uninstall keys just in case
foreach ($target in $targets) {
    $uninstPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall"
    Get-ChildItem $uninstPath | Where-Object { $_.GetValue("DisplayName") -like "*$target*" } | Remove-Item -Recurse -Force
    $uninstPath = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall"
    Get-ChildItem $uninstPath | Where-Object { $_.GetValue("DisplayName") -like "*$target*" } | Remove-Item -Recurse -Force
}

Write-Host ""
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "   CLEANUP COMPLETE!" -ForegroundColor Cyan
Write-Host "   You can now run pyinstaller.bat safely." -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan
Read-Host "Press Enter to exit"
