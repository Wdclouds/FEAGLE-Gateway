[CmdletBinding()]
param(
  [ValidateSet('status', 'apply', 'remove')]
  [string] $Action = 'status',
  [int] $DashboardPort = 6190,
  [int] $AndroidWsPort = 6191
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ruleGroup = 'FEAGLE-Gateway-LAN'
$rules = @(
  @{
    Name = "FEAGLE-LAN-Allow-Dashboard-$DashboardPort"
    DisplayName = "FEAGLE Gateway Console ($DashboardPort LAN Only)"
    Port = $DashboardPort
    Action = 'Allow'
    Profile = 'Private,Domain'
    RemoteAddress = 'LocalSubnet'
  },
  @{
    Name = "FEAGLE-LAN-Allow-AndroidWS-$AndroidWsPort"
    DisplayName = "FEAGLE Gateway Android WS ($AndroidWsPort LAN Only)"
    Port = $AndroidWsPort
    Action = 'Allow'
    Profile = 'Private,Domain'
    RemoteAddress = 'LocalSubnet'
  },
  @{
    Name = "FEAGLE-Public-Block-Dashboard-$DashboardPort"
    DisplayName = "FEAGLE Gateway Block Public Console ($DashboardPort)"
    Port = $DashboardPort
    Action = 'Block'
    Profile = 'Public'
    RemoteAddress = 'Any'
  },
  @{
    Name = "FEAGLE-Public-Block-AndroidWS-$AndroidWsPort"
    DisplayName = "FEAGLE Gateway Block Public Android WS ($AndroidWsPort)"
    Port = $AndroidWsPort
    Action = 'Block'
    Profile = 'Public'
    RemoteAddress = 'Any'
  }
)

function Test-IsAdmin {
  return ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
  )
}

function Show-Status {
  Write-Host "=== FEAGLE Windows Firewall (LAN Only: $DashboardPort / $AndroidWsPort) ===" -ForegroundColor Cyan
  $existing = Get-NetFirewallRule -Group $ruleGroup -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Host "[WARN] No FEAGLE LAN firewall rules installed yet." -ForegroundColor Yellow
    Write-Host "       Run as Administrator: .\feagle.cmd firewall apply"
    return
  }
  foreach ($r in $existing) {
    $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $r
    $af = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $r
    Write-Host ("  - {0,-42} | {1,-5} | Port={2} | Profile={3} | Remote={4} | Enabled={5}" -f `
      $r.Name, $r.Action, ($pf.LocalPort -join ','), $r.Profile, ($af.RemoteAddress -join ','), $r.Enabled)
  }
}

if ($Action -eq 'status') {
  Show-Status
  exit 0
}

if (-not (Test-IsAdmin)) {
  Write-Host "[ERROR] Modifying Windows Firewall requires Administrator privileges." -ForegroundColor Red
  Write-Host "        Please reopen PowerShell/CMD as Administrator and re-run."
  exit 1
}

if ($Action -eq 'remove') {
  Get-NetFirewallRule -Group $ruleGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  Write-Host "[OK] Removed all FEAGLE LAN firewall rules." -ForegroundColor Green
  exit 0
}

if ($Action -eq 'apply') {
  # Clean previous FEAGLE rules to avoid duplicates
  Get-NetFirewallRule -Group $ruleGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule

  foreach ($spec in $rules) {
    New-NetFirewallRule `
      -Name $spec.Name `
      -DisplayName $spec.DisplayName `
      -Group $ruleGroup `
      -Direction Inbound `
      -Protocol TCP `
      -LocalPort $spec.Port `
      -Action $spec.Action `
      -Profile ($spec.Profile -split ',') `
      -RemoteAddress $spec.RemoteAddress `
      -Enabled True | Out-Null
  }

  Write-Host "[OK] Applied LAN-only firewall rules for ports $DashboardPort and $AndroidWsPort." -ForegroundColor Green
  Write-Host "     - Private/Domain networks: ALLOW LocalSubnet only"
  Write-Host "     - Public networks:         BLOCK Any"
  Write-Host "     - Internal ports (6185/6192/6199): Bound to 127.0.0.1 only (no inbound rules)"
  Show-Status
  exit 0
}
