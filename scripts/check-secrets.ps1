[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $repoRoot
$errors = 0

try {
  Write-Host '=== FEAGLE-Gateway Windows Secret & Hygiene Gate (check-secrets.ps1) ===' -ForegroundColor Cyan

  # 1. Check tracked .env or local secret config files
  $forbiddenFiles = @(
    '.env',
    'apps/bridge/.env',
    'apps/gateway/.env',
    'apps/muse-bridge/.env',
    'apps/muse-bridge/config.local.json',
    'apps/muse-bridge/muse-secrets.json'
  )
  foreach ($f in $forbiddenFiles) {
    $tracked = git ls-files -- $f 2>$null
    if ($tracked) {
      Write-Host "[FAIL] Tracked secret file found: $f" -ForegroundColor Red
      $errors++
    }
  }
  if ($errors -eq 0) {
    Write-Host '[PASS] No tracked .env or local secret config files' -ForegroundColor Green
  }

  # 2. Check private keys and tokens
  $keys = git ls-files '*.pem' '*.key' 'id_rsa*' '*.token' 2>$null
  if ($keys) {
    Write-Host "[FAIL] Tracked key/token files found: $($keys -join ', ')" -ForegroundColor Red
    $errors++
  } else {
    Write-Host '[PASS] No tracked private key or .token files' -ForegroundColor Green
  }

  # 3. Check SQLite databases
  $dbs = git ls-files '*.db' '*.sqlite' '*.sqlite3' 2>$null
  if ($dbs) {
    Write-Host "[FAIL] Tracked SQLite database files found: $($dbs -join ', ')" -ForegroundColor Red
    $errors++
  } else {
    Write-Host '[PASS] No tracked SQLite database files' -ForegroundColor Green
  }

  # 4. Scan tracked source files for raw secret patterns (sk-..., ghp_..., gho_..., JWT)
  $secretRegex = '(sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})'
  $trackedFiles = git -c core.quotepath=false ls-files | Where-Object { $_ -notmatch '\.(png|jpg|jpeg|woff2|ico|apk|lock)$' -and $_ -notmatch 'package-lock\.json$' -and $_ -notmatch '\.test\.(js|ts|mjs)$' }
  $leaks = @()
  foreach ($file in $trackedFiles) {
    if (-not (Test-Path -LiteralPath $file)) { continue }
    $matches = Select-String -LiteralPath $file -Pattern $secretRegex -ErrorAction SilentlyContinue
    if ($matches) {
      foreach ($m in $matches) {
        if ($m.Line -match 'replace_with|example|dummy|test_secret|REDACTED|MASKED|\[REDACTED\]') { continue }
        $leaks += "$($file):$($m.LineNumber)"
      }
    }
  }
  if ($leaks.Count -gt 0) {
    Write-Host "[FAIL] Potential raw secrets found in tracked files:" -ForegroundColor Red
    $leaks | ForEach-Object { Write-Host "       $_" -ForegroundColor Red }
    $errors++
  } else {
    Write-Host '[PASS] No raw sk-*/ghp_*/JWT tokens detected in tracked files' -ForegroundColor Green
  }

  Write-Host '========================================================================'
  if ($errors -gt 0) {
    Write-Host "[FAIL] Security gate failed with $errors issue(s)." -ForegroundColor Red
    exit 1
  }
  Write-Host '[SUCCESS] All secret and hygiene checks passed!' -ForegroundColor Green
  exit 0
} finally {
  Pop-Location
}
