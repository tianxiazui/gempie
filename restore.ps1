$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$KitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Engine = Join-Path $KitRoot "scripts\apply-config.mjs"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine("未检测到 Node.js，请先安装 Node.js (>= 18)。")
  exit 1
}

$NodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 18) {
  [Console]::Error.WriteLine("检测到 Node.js 主版本为 $NodeMajor，要求 >= 18。")
  exit 1
}

Write-Host "=== 开始还原到部署前初始状态 ==="
node $Engine --mode restore
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("还原失败，退出码: $LASTEXITCODE")
  exit $LASTEXITCODE
}

Write-Host "`n已成功还原至初始快照。"
