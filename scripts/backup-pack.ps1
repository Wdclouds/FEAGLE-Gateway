[CmdletBinding()]
param(
  [string] $OutputDir = 'backups'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$backupRoot = Join-Path $repoRoot $OutputDir
New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null

$timestamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$archivePath = Join-Path $backupRoot "feagle_backup_$timestamp.zip"
$stagingDir = Join-Path ([System.IO.Path]::GetTempPath()) "feagle_pack_$timestamp"

Write-Host '=== FEAGLE-Gateway Windows Sanitized Backup (backup-pack.ps1) ===' -ForegroundColor Cyan

try {
  New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null
  $includePaths = @('apps', 'docs', 'scripts', 'tools', 'docker-compose.yml', '.env.example', 'README.md', 'feagle.cmd', 'package.json')
  $excludeDirs = @('node_modules', '.git', 'dist', 'build', '.gradle', 'data', 'logs', 'backups', '.tools')
  $excludePatterns = @('*.log', '*.apk', '*.sqlite', '*.sqlite3', '*.db', '*.token', '.env', 'config.local.json')

  foreach ($rel in $includePaths) {
    $src = Join-Path $repoRoot $rel
    if (-not (Test-Path $src)) { continue }
    $dst = Join-Path $stagingDir $rel
    if ((Get-Item $src).PSIsContainer) {
      Get-ChildItem -Path $src -Recurse -File | ForEach-Object {
        $relFile = $_.FullName.Substring($repoRoot.Length).TrimStart('\', '/')
        $parts = $relFile -split '[\\/]'
        foreach ($d in $excludeDirs) {
          if ($parts -contains $d) { return }
        }
        foreach ($pat in $excludePatterns) {
          if ($_.Name -like $pat) { return }
        }
        $targetFile = Join-Path $stagingDir $relFile
        New-Item -ItemType Directory -Force -Path (Split-Path $targetFile -Parent) | Out-Null
        Copy-Item -Path $_.FullName -Destination $targetFile -Force
      }
    } else {
      Copy-Item -Path $src -Destination $dst -Force
    }
  }

  Compress-Archive -Path (Join-Path $stagingDir '*') -DestinationPath $archivePath -Force
  $sizeKb = [Math]::Round((Get-Item $archivePath).Length / 1KB, 1)
  Write-Host "[OK] Sanitized backup created: $archivePath ($sizeKb KB)" -ForegroundColor Green
} finally {
  if (Test-Path $stagingDir) {
    Remove-Item -Path $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
