# Builds a self-contained DentoSense package that runs on any Windows 10/11 PC with nothing installed.
#
#   powershell -ExecutionPolicy Bypass -File tools\make-portable.ps1
#
# 1. Copies this computer's node.exe into .\runtime (Node.js is a single file; no installer needed).
# 2. Creates dist\DentoSense\ (ready to copy to a USB stick) and dist\DentoSense.zip.
#    Clinic data (the data\ folder) is NEVER included, so you can rebuild safely.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js was not found. Install Node.js 22.13+ from https://nodejs.org on THIS computer first.' }
$ver = (& $node --version)
Write-Host "Using Node.js $ver from $node"
$major, $minor = $ver.TrimStart('v').Split('.')[0..1] | ForEach-Object { [int]$_ }
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) { throw "Node.js $ver is too old. DentoSense needs 22.13 or newer." }

New-Item -ItemType Directory -Force "$root\runtime" | Out-Null
Copy-Item $node "$root\runtime\node.exe" -Force
Write-Host 'Copied node.exe into runtime\'

$dist = "$root\dist\DentoSense"
if (Test-Path "$root\dist") { Remove-Item "$root\dist" -Recurse -Force }
New-Item -ItemType Directory -Force $dist | Out-Null
$items = @('server.js', 'package.json', 'config.json', 'public', 'runtime', 'tools',
  'Start DentoSense.bat', 'Allow-Network-Access.bat', 'Add-To-Startup.bat', 'README.md', 'GUIDE.md')
foreach ($i in $items) { if (Test-Path "$root\$i") { Copy-Item "$root\$i" $dist -Recurse -Force } }
Compress-Archive -Path $dist -DestinationPath "$root\dist\DentoSense.zip" -Force

Write-Host ''
Write-Host 'Done!' -ForegroundColor Green
Write-Host "  Folder: $dist"
Write-Host "  Zip:    $root\dist\DentoSense.zip"
Write-Host 'Copy the DentoSense folder (or unzip the zip) onto the clinic server laptop, e.g. to C:\DentoSense,'
Write-Host 'then double-click "Start DentoSense.bat".'
