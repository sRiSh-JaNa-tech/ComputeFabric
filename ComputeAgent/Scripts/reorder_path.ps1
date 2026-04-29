$pythonPaths = @(
    "C:\Users\srish\AppData\Local\Programs\Python\Python311\Scripts\",
    "C:\Users\srish\AppData\Local\Programs\Python\Python311\"
)

function Update-PathString($currentPath) {
    if (-not $currentPath) { return $currentPath }
    $items = $currentPath -split ';' | Where-Object { $_ -ne "" }
    
    foreach ($p in $pythonPaths) {
        $cleanP = $p.TrimEnd('\')
        # Remove existing occurrences (both with and without trailing slash)
        $items = $items | Where-Object { 
            ($_.TrimEnd('\') -ne $cleanP)
        }
    }
    
    # Prepend the paths to the top
    $newPath = ($pythonPaths + $items) -join ';'
    return $newPath
}

# 1. Update User PATH
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
$newUserPath = Update-PathString $userPath
[Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
Write-Host "User PATH updated correctly."

# 2. Update System PATH (Requires Elevation)
$systemPath = [Environment]::GetEnvironmentVariable("Path", "Machine")
$newSystemPath = Update-PathString $systemPath

Write-Host "Triggering elevated System PATH update..."
$cmd = "[Environment]::SetEnvironmentVariable('Path', '$newSystemPath', 'Machine')"
Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command $cmd" -Verb RunAs -Wait

Write-Host "All operations complete. Please restart your terminal."
