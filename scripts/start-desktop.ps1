<#
.SYNOPSIS
  Build (if needed) and launch the Super MCP Hub WPF Desktop Floating Widget (.NET 11).
#>
[CmdletBinding()]
param(
  [switch]$Release,
  [switch]$Rebuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ProjectPath = Join-Path $RepoRoot 'desktop\SuperMcpHub.Desktop\SuperMcpHub.Desktop.csproj'
$Config = if ($Release) { 'Release' } else { 'Debug' }

# Prefer 64-bit dotnet where .NET 11 SDK is installed.
$dotnetExe = 'C:\Program Files\dotnet\dotnet.exe'
if (-not (Test-Path -LiteralPath $dotnetExe)) {
  $dotnetExe = (Get-Command dotnet -ErrorAction Stop).Source
}

$buildArgs = @('build', $ProjectPath, '-c', $Config, '--nologo')
if ($Rebuild) { $buildArgs += '--no-incremental' }

Write-Host "[INFO] 使用 $dotnetExe 构建 SuperMcpHub.Desktop ($Config, net11.0-windows)..." -ForegroundColor Cyan
& $dotnetExe @buildArgs
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}

$exePath = Join-Path $RepoRoot "desktop\SuperMcpHub.Desktop\bin\$Config\net11.0-windows\SuperMcpHub.Desktop.exe"
if (-not (Test-Path -LiteralPath $exePath)) {
  Write-Host "[ERROR] 未找到构建产物：$exePath" -ForegroundColor Red
  exit 1
}

Write-Host "[OK] 正在启动桌面悬浮监视器：$exePath" -ForegroundColor Green
Start-Process -FilePath $exePath -WorkingDirectory $RepoRoot
