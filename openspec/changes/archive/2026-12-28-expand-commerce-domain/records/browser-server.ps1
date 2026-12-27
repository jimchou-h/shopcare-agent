param([ValidateSet('parent', 'candidate')][string]$Version = 'parent')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../../../../..')).Path
$app = $root
if ($Version -eq 'parent') {
  $app = Join-Path $root 'reports/commerce-browser-parent-6af737c-verified'
  if (-not (Test-Path (Join-Path $app '.parent-6af737c'))) {
    if (Test-Path $app) { throw '父版目录已存在且未验证，请另选空目录或人工核对。' }
    New-Item -ItemType Directory -Path $app | Out-Null
    $archive = Join-Path $env:TEMP 'commerce-parent-browser-6af737c.tar'
    git -C $root archive --format=tar --output=$archive 6af737c -- src scripts content package.json pnpm-lock.yaml tsconfig.base.json tsconfig.json tsconfig.server.json tsconfig.scripts.json vite.config.ts
    if ($LASTEXITCODE -ne 0) { throw '父版导出失败' }
    tar -xf $archive -C $app
    if ($LASTEXITCODE -ne 0) { throw '父版解包失败' }
    Set-Content -LiteralPath (Join-Path $app '.parent-6af737c') -Value '6af737cd16f881153e2a8cb82446b305bda20a39'
  }
  $env:PORT='43001'; $env:MCP_PORT='43002'; $env:VITE_PORT='43003'
} else {
  $env:PORT='43101'; $env:MCP_PORT='43102'; $env:VITE_PORT='43103'
}
$env:CHAT_MODE='preset'; $env:POLICY_ANSWER_CHAIN='legacy'; $env:RETRIEVAL_STRATEGY='rule'
$env:DEEPSEEK_API_KEY=''; $env:SILICONFLOW_API_KEY=''
$env:TRACE_MODE='off'; $env:POLICY_VECTOR_BACKEND='memory'; $env:REDIS_URL=''
$env:LANGFUSE_PUBLIC_KEY=''; $env:LANGFUSE_SECRET_KEY=''; $env:LANGFUSE_BASE_URL=''
$env:DATABASE_PATH = Join-Path $env:TEMP "shopcare-browser-$Version-$([guid]::NewGuid().ToString('N')).sqlite"
$env:NODE_OPTIONS = '--require=' + (Join-Path $root 'tests/support/deny-external-network.cjs')
Write-Host "Version: $Version; URL: http://127.0.0.1:$env:VITE_PORT; synthetic DB: $env:DATABASE_PATH"
Push-Location $app
try { node scripts/dev.mjs } finally { Pop-Location }
