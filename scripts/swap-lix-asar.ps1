<#
.SYNOPSIS
  Swap a freshly built app.asar into the installed LiX (Program Files).
  Must run elevated (Program Files ACL): start it via
    Start-Process powershell -Verb RunAs -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File scripts\swap-lix-asar.ps1'
  It stops LiX, copies dist\win-unpacked\resources\app.asar over the installed
  one, verifies SHA-256 equality and relaunches. Back up the previous asar
  first (e.g. Copy-Item to dist\app.asar.bak-<oldhash8>) in a normal shell.
#>
param(
    [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
    [string]$SourceAsar = "",
    [string]$DestAsar = "C:\Program Files\LiX\resources\app.asar",
    [string]$ExePath = "C:\Program Files\LiX\LiX.exe",
    [string]$LogPath = ""
)
$ErrorActionPreference = 'Stop'
if (-not $SourceAsar) { $SourceAsar = Join-Path $RepoRoot 'dist\win-unpacked\resources\app.asar' }
if (-not $LogPath) { $LogPath = Join-Path $RepoRoot 'dist\swap-result.txt' }
try {
    Get-Process LiX -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 2
    $newHash = (Get-FileHash $SourceAsar -Algorithm SHA256).Hash
    Copy-Item $SourceAsar $DestAsar -Force
    $dstHash = (Get-FileHash $DestAsar -Algorithm SHA256).Hash
    "NEW=$newHash`nDST=$dstHash`nMATCH=$($newHash -eq $dstHash)" | Set-Content $LogPath -Encoding ascii
    if ($newHash -eq $dstHash) {
        Start-Process $ExePath
    }
} catch {
    "ERROR: $($_.Exception.Message)" | Set-Content $LogPath -Encoding ascii
    throw
}
