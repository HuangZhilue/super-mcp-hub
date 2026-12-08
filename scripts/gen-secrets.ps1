<#
.SYNOPSIS
  Generate high-entropy OAuth & master password secrets for Super MCP Hub (.env).

.DESCRIPTION
  Generates cryptographically random OAUTH_CLIENT_ID, OAUTH_CLIENT_SECRET, and
  HUB_MASTER_PASSWORD values using .NET RandomNumberGenerator and writes them to
  <repo>\.env based on .env.example.

  By default, if .env already exists, this script refuses to overwrite it so
  existing credentials and linked Gemini sessions are never clobbered.

.PARAMETER Force
  Overwrite an existing .env file with freshly generated secrets.

.PARAMETER PublicUrl
  Optional HUB_PUBLIC_URL (e.g. https://mcp.your-domain.com) to write into .env.

.PARAMETER EnvPath
  Optional target .env path (defaults to <repo>\.env).
#>
[CmdletBinding()]
param(
  [switch]$Force,
  [string]$PublicUrl,
  [string]$EnvPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ExamplePath = Join-Path $RepoRoot '.env.example'
if ([string]::IsNullOrWhiteSpace($EnvPath)) {
  $EnvPath = Join-Path $RepoRoot '.env'
}

if ((Test-Path -LiteralPath $EnvPath) -and (-not $Force)) {
  Write-Host "[Super MCP Hub] .env 已存在：$EnvPath" -ForegroundColor Yellow
  Write-Host "为防止覆盖现有密钥与已绑定的 Gemini 授权，默认不覆盖。" -ForegroundColor Yellow
  Write-Host "如确认要重新生成，请使用：.\scripts\gen-secrets.ps1 -Force" -ForegroundColor Cyan
  exit 0
}

function New-RandomBase64Url {
  param(
    [Parameter(Mandatory = $true)]
    [ValidateRange(16, 128)]
    [int]$ByteLength
  )
  $bytes = New-Object byte[] $ByteLength
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

$ClientId = "smh_client_$(New-RandomBase64Url -ByteLength 24)"
$ClientSecret = "smh_secret_$(New-RandomBase64Url -ByteLength 36)"
$MasterPassword = New-RandomBase64Url -ByteLength 24

$ResolvedPublicUrl = if (-not [string]::IsNullOrWhiteSpace($PublicUrl)) {
  $PublicUrl.Trim().TrimEnd('/')
} else {
  'https://mcp.your-domain.com'
}

if (Test-Path -LiteralPath $ExamplePath) {
  $lines = Get-Content -LiteralPath $ExamplePath -Encoding UTF8
  $outputLines = New-Object System.Collections.Generic.List[string]
  $seenKeys = @{}

  foreach ($line in $lines) {
    if ($line -match '^\s*HUB_PUBLIC_URL=') {
      $outputLines.Add("HUB_PUBLIC_URL=$ResolvedPublicUrl")
      $seenKeys['HUB_PUBLIC_URL'] = $true
    } elseif ($line -match '^\s*OAUTH_CLIENT_ID=') {
      $outputLines.Add("OAUTH_CLIENT_ID=$ClientId")
      $seenKeys['OAUTH_CLIENT_ID'] = $true
    } elseif ($line -match '^\s*OAUTH_CLIENT_SECRET=') {
      $outputLines.Add("OAUTH_CLIENT_SECRET=$ClientSecret")
      $seenKeys['OAUTH_CLIENT_SECRET'] = $true
    } elseif ($line -match '^\s*HUB_MASTER_PASSWORD=') {
      $outputLines.Add("HUB_MASTER_PASSWORD=$MasterPassword")
      $seenKeys['HUB_MASTER_PASSWORD'] = $true
    } else {
      $outputLines.Add($line)
    }
  }

  if (-not $seenKeys.ContainsKey('HUB_PUBLIC_URL')) { $outputLines.Add("HUB_PUBLIC_URL=$ResolvedPublicUrl") }
  if (-not $seenKeys.ContainsKey('OAUTH_CLIENT_ID')) { $outputLines.Add("OAUTH_CLIENT_ID=$ClientId") }
  if (-not $seenKeys.ContainsKey('OAUTH_CLIENT_SECRET')) { $outputLines.Add("OAUTH_CLIENT_SECRET=$ClientSecret") }
  if (-not $seenKeys.ContainsKey('HUB_MASTER_PASSWORD')) { $outputLines.Add("HUB_MASTER_PASSWORD=$MasterPassword") }

  $content = ($outputLines -join "`r`n") + "`r`n"
} else {
  $content = @"
HUB_PUBLIC_URL=$ResolvedPublicUrl
GATEWAY_PORT=3333
ADMIN_PORT=3334
OAUTH_CLIENT_ID=$ClientId
OAUTH_CLIENT_SECRET=$ClientSecret
HUB_MASTER_PASSWORD=$MasterPassword
OAUTH_EXTRA_REDIRECT_PREFIXES=
DATA_DIR=./data
CONFIG_PATH=./config/hub.config.json
"@ + "`r`n"
}

$envDir = Split-Path -Parent $EnvPath
if (-not [string]::IsNullOrWhiteSpace($envDir) -and (-not (Test-Path -LiteralPath $envDir))) {
  New-Item -ItemType Directory -Path $envDir -Force | Out-Null
}

# Write UTF-8 without BOM for maximum compatibility
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($EnvPath, $content, $utf8NoBom)

Write-Host ""
Write-Host "[Super MCP Hub] 已生成高强度随机密钥并写入：$EnvPath" -ForegroundColor Green
Write-Host "  - OAUTH_CLIENT_ID      : 已生成 (smh_client_...)" -ForegroundColor Gray
Write-Host "  - OAUTH_CLIENT_SECRET  : 已生成 (smh_secret_...)" -ForegroundColor Gray
Write-Host "  - HUB_MASTER_PASSWORD  : 已生成 (32 位随机字符)" -ForegroundColor Gray
Write-Host "  - HUB_PUBLIC_URL       : $ResolvedPublicUrl" -ForegroundColor Gray
Write-Host ""
Write-Host "下一步：" -ForegroundColor Cyan
Write-Host "  1. 打开 .env，将 HUB_PUBLIC_URL 修改为你实际的 HTTPS 域名（不带末尾斜杠）。"
Write-Host "  2. .env 已加入 .gitignore，切勿提交到 Git 仓库或分享给他人。"
Write-Host "  3. 运行 .\scripts\start-windows.ps1 启动双端口服务。"
Write-Host ""
