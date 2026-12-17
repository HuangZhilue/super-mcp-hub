<#
.SYNOPSIS
  Validate runtime, build missing dist bundles, and launch Super MCP Hub on Windows.

.DESCRIPTION
  1. Verifies Node.js >= 22.13 (required for built-in node:sqlite and ESM runtime).
  2. Checks dependencies (node_modules) and builds missing or stale server/dist & web/dist.
  3. Starts the dual-port service (Gateway on 127.0.0.1:3333 + Admin on 127.0.0.1:3334)
     and prints console URLs & quick operational tips.

.PARAMETER Rebuild
  Force a full `npm run build` before starting even if dist folders already exist.

.PARAMETER SkipInstall
  Do not automatically run `npm install` when node_modules is missing.
#>
[CmdletBinding()]
param(
  [switch]$Rebuild,
  [switch]$SkipInstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Invoke-Npm {
  param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$NpmArgs
  )

  # Prefer npm.cmd on Windows; npm.ps1 accesses $MyInvocation.Statement, which throws
  # PropertyNotFoundStrict in Windows PowerShell 5.1 under Set-StrictMode -Version Latest.
  $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($npmCmd) {
    & $npmCmd.Source @NpmArgs
    return
  }

  Set-StrictMode -Off
  & npm @NpmArgs
}

function Read-DotEnvMap {
  param([string]$Path)
  $map = @{}
  if (-not (Test-Path -LiteralPath $Path)) {
    return $map
  }
  foreach ($rawLine in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
    $line = $rawLine.Trim()
    if ($line -eq '' -or $line.StartsWith('#')) { continue }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"') -and $v.Length -ge 2) -or
        ($v.StartsWith("'") -and $v.EndsWith("'") -and $v.Length -ge 2)) {
      $v = $v.Substring(1, $v.Length - 2)
    }
    $map[$k] = $v
  }
  return $map
}

function Test-SourceNewerThan {
  param(
    [string[]]$SourcePaths,
    [string]$OutputPath
  )

  if (-not (Test-Path -LiteralPath $OutputPath -PathType Leaf)) {
    return $true
  }

  $outputTime = (Get-Item -LiteralPath $OutputPath).LastWriteTimeUtc
  foreach ($sourcePath in $SourcePaths) {
    if (-not (Test-Path -LiteralPath $sourcePath)) { continue }
    $sourceItem = Get-Item -LiteralPath $sourcePath
    $sourceFiles = if ($sourceItem.PSIsContainer) {
      Get-ChildItem -LiteralPath $sourcePath -File -Recurse
    } else {
      @($sourceItem)
    }

    foreach ($sourceFile in $sourceFiles) {
      if ($sourceFile.LastWriteTimeUtc -gt $outputTime) {
        return $true
      }
    }
  }

  return $false
}

# 1. Validate Node.js >= 22.13
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "[ERROR] 未检测到 Node.js，请先安装 Node.js >= 22.13 LTS (https://nodejs.org/)。" -ForegroundColor Red
  exit 1
}

$nodeVersionRaw = (& node -v).Trim()
if ($nodeVersionRaw -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
  Write-Host "[ERROR] 无法解析 Node.js 版本：$nodeVersionRaw" -ForegroundColor Red
  exit 1
}

$major = [int]$Matches[1]
$minor = [int]$Matches[2]
if (($major -lt 22) -or ($major -eq 22 -and $minor -lt 13)) {
  Write-Host "[ERROR] 当前 Node.js 版本为 $nodeVersionRaw，Super MCP Hub 需要 >= 22.13.0。" -ForegroundColor Red
  Write-Host "请升级 Node.js LTS（内置 node:sqlite 依赖 >= 22.13）。" -ForegroundColor Yellow
  exit 1
}
Write-Host "[OK] Node.js $nodeVersionRaw" -ForegroundColor Green

# 2. Check .env presence
$envFile = Join-Path $RepoRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
  Write-Host "[WARN] 未检测到 .env 文件：$envFile" -ForegroundColor Yellow
  Write-Host "建议先运行 .\scripts\gen-secrets.ps1 生成高强度密钥与主密码。" -ForegroundColor Yellow
}

$dotEnv = Read-DotEnvMap -Path $envFile
$gatewayPort = if ($env:GATEWAY_PORT) { $env:GATEWAY_PORT } elseif ($dotEnv.ContainsKey('GATEWAY_PORT') -and $dotEnv['GATEWAY_PORT']) { $dotEnv['GATEWAY_PORT'] } else { '3333' }
$adminPort = if ($env:ADMIN_PORT) { $env:ADMIN_PORT } elseif ($dotEnv.ContainsKey('ADMIN_PORT') -and $dotEnv['ADMIN_PORT']) { $dotEnv['ADMIN_PORT'] } else { '3334' }
$publicUrl = if ($env:HUB_PUBLIC_URL) { $env:HUB_PUBLIC_URL } elseif ($dotEnv.ContainsKey('HUB_PUBLIC_URL') -and $dotEnv['HUB_PUBLIC_URL']) { $dotEnv['HUB_PUBLIC_URL'] } else { "http://127.0.0.1:$gatewayPort" }

if ((-not $env:HUB_MASTER_PASSWORD) -and ((-not $dotEnv.ContainsKey('HUB_MASTER_PASSWORD')) -or [string]::IsNullOrWhiteSpace($dotEnv['HUB_MASTER_PASSWORD']))) {
  Write-Host "[WARN] HUB_MASTER_PASSWORD 未配置，Gemini OAuth 授权页将无法完成认证。" -ForegroundColor Yellow
}

Push-Location $RepoRoot
try {
  # 3. Ensure node_modules exists
  $nodeModulesDir = Join-Path $RepoRoot 'node_modules'
  if ((-not (Test-Path -LiteralPath $nodeModulesDir)) -and (-not $SkipInstall)) {
    Write-Host "[INFO] 未检测到 node_modules，正在执行 npm install ..." -ForegroundColor Cyan
    Invoke-Npm install
    if ($LASTEXITCODE -ne 0) {
      Write-Host "[ERROR] npm install 失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
      exit $LASTEXITCODE
    }
  }

  # 4. Build missing or stale dist bundles (or when -Rebuild is passed)
  $serverDistEntry = Join-Path $RepoRoot 'server\dist\index.js'
  $webDistIndex = Join-Path $RepoRoot 'web\dist\index.html'
  $serverBuildInputs = @(
    (Join-Path $RepoRoot 'server\src'),
    (Join-Path $RepoRoot 'server\tsconfig.json'),
    (Join-Path $RepoRoot 'server\tsconfig.build.json'),
    (Join-Path $RepoRoot 'server\package.json'),
    (Join-Path $RepoRoot 'package.json')
  )
  $webBuildInputs = @(
    (Join-Path $RepoRoot 'web\src'),
    (Join-Path $RepoRoot 'web\index.html'),
    (Join-Path $RepoRoot 'web\vite.config.ts'),
    (Join-Path $RepoRoot 'web\tsconfig.json'),
    (Join-Path $RepoRoot 'web\package.json'),
    (Join-Path $RepoRoot 'web\tailwind.config.js'),
    (Join-Path $RepoRoot 'web\postcss.config.js'),
    (Join-Path $RepoRoot 'package.json')
  )
  $serverNeedsBuild = $Rebuild -or (Test-SourceNewerThan -SourcePaths $serverBuildInputs -OutputPath $serverDistEntry)
  $webNeedsBuild = $Rebuild -or (Test-SourceNewerThan -SourcePaths $webBuildInputs -OutputPath $webDistIndex)
  $needsBuild = $serverNeedsBuild -or $webNeedsBuild

  if ($needsBuild) {
    Write-Host "[INFO] 检测到构建产物缺失或落后于源文件，正在执行 npm run build ..." -ForegroundColor Cyan
    Invoke-Npm run build
    if ($LASTEXITCODE -ne 0) {
      Write-Host "[ERROR] npm run build 失败（退出码 $LASTEXITCODE）。" -ForegroundColor Red
      exit $LASTEXITCODE
    }
    Write-Host "[OK] 服务端与前端控制台构建完成。" -ForegroundColor Green
  } else {
    Write-Host "[OK] server/dist 与 web/dist 均为最新，跳过构建（如需强制重编请加 -Rebuild）。" -ForegroundColor Green
  }

  # 5. Print startup summary & quick tips
  Write-Host ""
  Write-Host "======================================================================" -ForegroundColor Cyan
  Write-Host "  Super MCP Hub 正在启动（双端口物理隔离架构）" -ForegroundColor Cyan
  Write-Host "======================================================================" -ForegroundColor Cyan
  Write-Host "  本地管理控制台 (仅本机) : http://127.0.0.1:$adminPort" -ForegroundColor Green
  Write-Host "  本地 MCP 网关 (FRP 源)  : http://127.0.0.1:$gatewayPort" -ForegroundColor Yellow
  Write-Host "  公网入口 (HUB_PUBLIC_URL): $publicUrl" -ForegroundColor White
  Write-Host "----------------------------------------------------------------------" -ForegroundColor DarkGray
  Write-Host "  快速提示：" -ForegroundColor Gray
  Write-Host "    • 仅将 $gatewayPort 映射到 FRP，绝对禁止对外映射 $adminPort！" -ForegroundColor Gray
  Write-Host "    • 新开终端运行 'npm run doctor' 一键体检双端口隔离、公网 HTTPS 与 MCP 探活。" -ForegroundColor Gray
  Write-Host "    • 在浏览器打开 http://127.0.0.1:$adminPort 配置工作区目录与资产开关。" -ForegroundColor Gray
  Write-Host "    • 按 Ctrl+C 优雅停止服务（自动清理所有子进程树，避免 Windows 僵尸进程）。" -ForegroundColor Gray
  Write-Host "======================================================================" -ForegroundColor Cyan
  Write-Host ""

  # 6. Start dual-port Node server
  & node $serverDistEntry
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
