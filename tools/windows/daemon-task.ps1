[CmdletBinding()]
param(
  [ValidateSet('status', 'install', 'uninstall', 'start', 'stop')]
  [string] $Action = 'status',
  [string] $TaskName = 'FEAGLE-Gateway-Local'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$startScript = Join-Path $projectRoot 'tools\windows\start-local.js'
$stopScript = Join-Path $projectRoot 'tools\windows\stop-local.js'
$nodeExe = (Get-Command node -ErrorAction Stop).Source

function Show-TaskStatus {
  Write-Host "=== FEAGLE Windows Task Scheduler Daemon ($TaskName) ===" -ForegroundColor Cyan
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Host "[INFO] Scheduled task '$TaskName' is NOT registered." -ForegroundColor Yellow
    Write-Host "       Install with: .\feagle.cmd daemon install"
    return
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
  Write-Host "  TaskName:        $($task.TaskName)"
  Write-Host "  State:           $($task.State)"
  if ($info) {
    Write-Host "  LastRunTime:     $($info.LastRunTime)"
    Write-Host "  LastTaskResult:  $($info.LastTaskResult)"
  }
  $act = $task.Actions | Select-Object -First 1
  if ($act) {
    Write-Host "  Command:         $($act.Execute) $($act.Arguments)"
    Write-Host "  WorkingDir:      $($act.WorkingDirectory)"
  }
}

switch ($Action) {
  'status' {
    Show-TaskStatus
    exit 0
  }
  'install' {
    $arguments = "`"$startScript`" --daemon --no-browser"
    $taskAction = New-ScheduledTaskAction -Execute $nodeExe -Argument $arguments -WorkingDirectory $projectRoot
    $triggers = @(
      (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
      (New-ScheduledTaskTrigger -AtStartup)
    )
    $settings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -StartWhenAvailable `
      -MultipleInstances IgnoreNew `
      -ExecutionTimeLimit (New-TimeSpan -Days 0) `
      -RestartCount 3 `
      -RestartInterval (New-TimeSpan -Minutes 1)

    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask `
      -TaskName $TaskName `
      -Description 'FEAGLE-Gateway Windows Local LAN Daemon (Bridge + Gateway + Muse Bridge with auto-restart & log rotation)' `
      -Action $taskAction `
      -Trigger $triggers `
      -Settings $settings `
      -Principal $principal `
      -Force | Out-Null

    Write-Host "[OK] Registered Windows Scheduled Task '$TaskName' (AtStartup + AtLogOn, auto-restart on crash)." -ForegroundColor Green
    Show-TaskStatus
    exit 0
  }
  'uninstall' {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
      Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Host "[OK] Removed Windows Scheduled Task '$TaskName'." -ForegroundColor Green
    } else {
      Write-Host "[INFO] Scheduled task '$TaskName' does not exist." -ForegroundColor Yellow
    }
    exit 0
  }
  'start' {
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "[OK] Triggered Scheduled Task '$TaskName'." -ForegroundColor Green
    Start-Sleep -Seconds 2
    Show-TaskStatus
    exit 0
  }
  'stop' {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    & $nodeExe $stopScript
    Write-Host "[OK] Stopped '$TaskName' and local FEAGLE processes." -ForegroundColor Green
    exit 0
  }
}
