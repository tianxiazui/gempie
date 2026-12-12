$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$KitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Engine = Join-Path $KitRoot "scripts\apply-config.mjs"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine("未检测到 Node.js，请先安装 Node.js (>= 18.19)。")
  exit 1
}

Write-Host "=== 开始还原快照中的受管配置 ==="
node $Engine --mode restore
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("还原失败，退出码: $LASTEXITCODE")
  exit $LASTEXITCODE
}

Write-Host "`n已成功还原受管配置。"
