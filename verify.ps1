$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$KitRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VerifyScript = Join-Path $KitRoot "scripts\verify.mjs"

& node $VerifyScript
exit $LASTEXITCODE
