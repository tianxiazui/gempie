$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$KitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$Engine = Join-Path $KitRoot "scripts\apply-config.mjs"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  [Console]::Error.WriteLine("未检测到 Node.js，请先安装 Node.js (>= 18.19) 后再运行 deploy.ps1。")
  exit 1
}

Write-Host "=== 开始部署 Gempie (Gemini + Magpie + Codex) 本地四层 Harness ==="
node $Engine --mode deploy @args
if ($LASTEXITCODE -ne 0) {
  [Console]::Error.WriteLine("部署失败，退出码: $LASTEXITCODE")
  exit $LASTEXITCODE
}

Write-Host "`n部署完成！建议接着运行 .\verify.ps1 进行四层护栏验证。"
