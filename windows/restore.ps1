# Puts the BerryGoodTunes library back from a backup made by the app (Settings > Library backup).
# On a new PC, run setup.cmd first.
param([string]$Folder)
$ErrorActionPreference = 'Continue'
$server = Join-Path (Split-Path -Parent $PSScriptRoot) 'server'
$python = Join-Path $server '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) { Write-Host 'Run setup.cmd first, then this again.'; exit 1 }

if (-not $Folder) {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = 'Pick the "BerryGoodTunes Backup" folder'
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { Write-Host 'Cancelled. Nothing was changed.'; exit 1 }
    $Folder = $dialog.SelectedPath
}

# The server must not be running while its library is swapped.
Stop-ScheduledTask -TaskName 'BerryTunes' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" |
    Where-Object { $_.CommandLine -like '*uvicorn*app:app*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2

Set-Location $server
& $python backup.py restore $Folder

# Start it again, whatever happened above.
& (Join-Path $PSScriptRoot 'restart.ps1')
