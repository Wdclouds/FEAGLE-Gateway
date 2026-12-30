[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string] $Component = 'help',

  # 子脚本的开关参数在这里显式声明，避免 PowerShell 参数绑定阶段
  # 把 "-Switch" 当成未知命名参数直接拒绝（ValueFromRemainingArguments
  # 只收集位置参数，收集不到开关）。
  [switch] $ConfirmInstall,
  [switch] $ConfirmAgentInstall,
  [switch] $AcceptAndroidSdkLicense,
  [switch] $DryRun,

  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]] $RemainingArguments
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$projectRoot = Resolve-Path (Join-Path $PSScriptRoot '..')

function Show-Usage {
  Write-Host @'
FEAGLE Gateway CLI

Usage / 用法:
  .\feagle.cmd setup            Interactive terminal setup wizard / 终端交互式安装配置向导
  .\feagle.cmd start            Start local service stack / 启动本地全套服务栈 (Bridge + Gateway + Muse)
  .\feagle.cmd stop             Stop local service stack / 一键停止本地全套服务栈
  .\feagle.cmd doctor           Run system health check / 运行系统体检大夫 (端口/进程/平板/防火墙/守护)
  .\feagle.cmd status           Alias for doctor / 查看运行状态
  .\feagle.cmd firewall <act>   Manage LAN-only firewall rules / 管理局域网防火墙规则 (status|apply|remove)
  .\feagle.cmd daemon <act>     Manage Windows startup daemon / 管理开机自启守护 (status|install|start|stop|uninstall)
  .\feagle.cmd muse <act>       Muse bridge CLI / Muse 桥管理 (status|bind|inbox|reply)
  .\feagle.cmd secrets          Run secret & git hygiene check / 运行密钥与仓库脱敏门禁
  .\feagle.cmd backup           Create sanitized zip backup / 创建脱敏备份归档
  .\feagle.cmd bridge start     Start the SSH tunnel / 启动 SSH 隧道模式 (仅远端 ECS 使用)
  .\feagle.cmd android doctor   Diagnose Android tablet connection / 诊断安卓平板连接
  .\feagle.cmd env              Check environment & runtimes / 检查运行环境
  .\feagle.cmd protocol check   Verify OneBot v11 schema / 协议校验
'@
}

switch ($Component.ToLowerInvariant()) {
  'setup' {
    & node (Join-Path $projectRoot 'tools\windows\setup-wizard.js') @RemainingArguments
    exit $LASTEXITCODE
  }
  'start' {
    & node (Join-Path $projectRoot 'tools\windows\start-local.js') @RemainingArguments
    exit $LASTEXITCODE
  }
  'stop' {
    & node (Join-Path $projectRoot 'tools\windows\stop-local.js') @RemainingArguments
    exit $LASTEXITCODE
  }
  { $_ -in @('doctor', 'status') } {
    & node (Join-Path $projectRoot 'tools\windows\doctor.js') @RemainingArguments
    exit $LASTEXITCODE
  }
  'firewall' {
    $act = if ($RemainingArguments -and $RemainingArguments.Count -gt 0) { $RemainingArguments[0] } else { 'status' }
    & (Join-Path $projectRoot 'tools\windows\firewall-lan.ps1') -Action $act
    if (-not $?) { exit 1 }
    exit 0
  }
  'daemon' {
    $act = if ($RemainingArguments -and $RemainingArguments.Count -gt 0) { $RemainingArguments[0] } else { 'status' }
    & (Join-Path $projectRoot 'tools\windows\daemon-task.ps1') -Action $act
    if (-not $?) { exit 1 }
    exit 0
  }
  'muse' {
    & node (Join-Path $projectRoot 'apps\muse-bridge\src\cli.js') @RemainingArguments
    exit $LASTEXITCODE
  }
  'secrets' {
    & (Join-Path $projectRoot 'scripts\check-secrets.ps1')
    if (-not $?) { exit 1 }
    exit 0
  }
  'backup' {
    & (Join-Path $projectRoot 'scripts\backup-pack.ps1')
    if (-not $?) { exit 1 }
    exit 0
  }
  'bridge' {
    & (Join-Path $projectRoot 'tools\windows-bridge\wxbot.ps1') `
      'bridge' @RemainingArguments
    exit $LASTEXITCODE
  }
  'android' {
    # 子脚本的具名/开关参数必须保持语义透传。
    #
    # PowerShell 5.1 有两个坑：
    # 1) @RemainingArguments 是 string[]，直接数组 splat 会把 "-Switch"
    #    也当位置参数传给子脚本（"找不到接受实际参数"）。
    # 2) 无 BOM 的 UTF-8 文件 + 中文注释时，注释可能吞掉换行与后续代码
    #    （本文件必须保持 UTF-8 with BOM）。
    #
    # 修复：把 "-Switch" 显式映射为 hashtable splat（hashtable 能保留
    # switch 语义），其余参数按位置数组 splat 转发。
    $positional = @()
    $splat = @{}
    foreach ($arg in $RemainingArguments) {
      if ($arg -match '^-([A-Za-z]+)$') {
        $name = $Matches[1]
        switch ($name) {
          'ConfirmInstall'          { $splat['ConfirmInstall'] = $true }
          'ConfirmAgentInstall'     { $splat['ConfirmAgentInstall'] = $true }
          'AcceptAndroidSdkLicense' { $splat['AcceptAndroidSdkLicense'] = $true }
          'DryRun'                  { $splat['DryRun'] = $true }
          default                   { $positional += $arg }
        }
      } else {
        $positional += $arg
      }
    }
    # 显式声明的开关参数也要转发给子脚本
    if ($ConfirmInstall) { $splat['ConfirmInstall'] = $true }
    if ($ConfirmAgentInstall) { $splat['ConfirmAgentInstall'] = $true }
    if ($AcceptAndroidSdkLicense) { $splat['AcceptAndroidSdkLicense'] = $true }
    if ($DryRun) { $splat['DryRun'] = $true }
    & (Join-Path $projectRoot 'tools\windows-android\feagle-android.ps1') `
      @positional @splat
    # 子脚本是 .ps1，不会设置 $LASTEXITCODE（StrictMode 下访问未定义变量会报错）。
    # 用 $? 反映调用是否成功。
    if (-not $?) { exit 1 }
    exit 0
  }
  'env' {
    . (Join-Path $projectRoot 'tools\windows\auto-env.ps1')
    $net = Get-NetworkProfile
    $null = Resolve-NodeRuntime -NetworkProfile $net -ProjectRoot $projectRoot
    exit 0
  }
  'protocol' {
    if ($RemainingArguments.Count -gt 0 -and $RemainingArguments[0] -ne 'check') {
      Show-Usage
      exit 2
    }
    & node (Join-Path $projectRoot 'packages\protocol\check.mjs')
    exit $LASTEXITCODE
  }
  { $_ -in @('help', '-h', '--help') } {
    Show-Usage
    exit 0
  }
  default {
    Show-Usage
    exit 2
  }
}
