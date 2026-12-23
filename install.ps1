#Requires -Version 5.1
<#
.SYNOPSIS
  XiaoxingBot Gateway V1 — Zero-Clone Remote Bootstrapper (Windows PowerShell).
.DESCRIPTION
  Downloads only the self-contained `deploy/` standalone suite manager into
  `%USERPROFILE%\.dsh\xiaoxing\cli` (override via $env:XIAOXING_CLI_DIR) without
  requiring `git clone`, verifies `deploy\core\cli.mjs`, and optionally forwards
  arguments straight to `deploy\xiaoxing.ps1`.
.EXAMPLE
  # Install standalone CLI only:
  irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex
.EXAMPLE
  # One-command from-scratch setup (Web CLI + @xiaoxing/gateway):
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1))) setup --mode web --start
#>
[CmdletBinding()]
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ForwardArgs
)

& {
param([string[]]$ArgsToForward, [bool]$IsExternalScript)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Repo = if ($env:XIAOXING_REPO) { $env:XIAOXING_REPO } else { 'xiaoxing-nya/xiaoxing-gateway-dsh' }
$Ref = if ($env:XIAOXING_REF) { $env:XIAOXING_REF } else { 'main' }
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$CliDir = if ($env:XIAOXING_CLI_DIR) { $env:XIAOXING_CLI_DIR } else { Join-Path $DshHome 'xiaoxing\cli' }
$ArchiveUrl = if ($env:XIAOXING_ARCHIVE_URL) { $env:XIAOXING_ARCHIVE_URL } else { "https://github.com/$Repo/archive/$Ref.zip" }

function Write-Info([string]$Msg) {
  [Console]::Error.WriteLine("[xiaoxing-install] $Msg")
}

function Assert-NodeAvailable {
  if ($env:XIAOXING_NODE -and (Test-Path -LiteralPath $env:XIAOXING_NODE)) { return }
  $cmd = Get-Command 'node' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    try {
      $ver = (& $cmd.Source -v).Trim()
      if ($ver -notmatch '^v(2[4-9]|[3-9]\d)\.') {
        Write-Info "WARNING: Found Node.js $ver, but DSH requires ^24.22.3 || >=26.13.1."
      }
    } catch {}
    return
  }
  if ($env:LOCALAPPDATA) {
    $desktopExe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
    if (Test-Path -LiteralPath $desktopExe) { return }
  }
  throw 'Node.js (>= 24.22.3) was not found. Install Node.js from https://nodejs.org or set $env:XIAOXING_NODE.'
}

Assert-NodeAvailable

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("xiaoxing-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
  $ArchiveFile = Join-Path $TempDir 'gateway.zip'
  $ExtractDir = Join-Path $TempDir 'extracted'

  Write-Info "Fetching standalone CLI from $ArchiveUrl ..."
  $LocalPath = $null
  if ($ArchiveUrl -match '^file://') {
    $LocalPath = ([Uri]$ArchiveUrl).LocalPath
  } elseif ($ArchiveUrl -notmatch '^https?://') {
    $LocalPath = $ArchiveUrl
  }
  if ($LocalPath) {
    if (-not (Test-Path -LiteralPath $LocalPath)) {
      throw "Local archive not found: $LocalPath"
    }
    Copy-Item -LiteralPath $LocalPath -Destination $ArchiveFile -Force
  } else {
    if ($PSVersionTable.PSVersion.Major -lt 6) {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $ArchiveFile -UseBasicParsing
  }

  Expand-Archive -LiteralPath $ArchiveFile -DestinationPath $ExtractDir -Force

  $SourceDeploy = $null
  $direct = Join-Path $ExtractDir 'deploy'
  if (Test-Path -LiteralPath (Join-Path $direct 'core\cli.mjs')) {
    $SourceDeploy = $direct
  } else {
    foreach ($sub in (Get-ChildItem -LiteralPath $ExtractDir -Directory)) {
      $cand = Join-Path $sub.FullName 'deploy'
      if (Test-Path -LiteralPath (Join-Path $cand 'core\cli.mjs')) {
        $SourceDeploy = $cand
        break
      }
    }
  }

  if (-not $SourceDeploy -or -not (Test-Path -LiteralPath (Join-Path $SourceDeploy 'xiaoxing.ps1'))) {
    throw 'Downloaded archive did not contain deploy\core\cli.mjs and deploy\xiaoxing.ps1.'
  }

  New-Item -ItemType Directory -Force -Path $CliDir | Out-Null
  $TargetDeploy = Join-Path $CliDir 'deploy'
  $StagingDeploy = Join-Path $CliDir ("deploy.new." + $PID)
  $BackupDeploy = Join-Path $CliDir ("deploy.old." + $PID)

  if (Test-Path -LiteralPath $StagingDeploy) { Remove-Item -Recurse -Force -LiteralPath $StagingDeploy }
  if (Test-Path -LiteralPath $BackupDeploy) { Remove-Item -Recurse -Force -LiteralPath $BackupDeploy }
  Copy-Item -Recurse -Force -LiteralPath $SourceDeploy -Destination $StagingDeploy

  if (Test-Path -LiteralPath $TargetDeploy) {
    Move-Item -LiteralPath $TargetDeploy -Destination $BackupDeploy
  }
  try {
    Move-Item -LiteralPath $StagingDeploy -Destination $TargetDeploy
  } catch {
    if (Test-Path -LiteralPath $BackupDeploy) {
      Move-Item -LiteralPath $BackupDeploy -Destination $TargetDeploy -ErrorAction SilentlyContinue
    }
    throw
  }
  if (Test-Path -LiteralPath $BackupDeploy) {
    Remove-Item -Recurse -Force -LiteralPath $BackupDeploy -ErrorAction SilentlyContinue
  }

  $Runner = Join-Path $TargetDeploy 'xiaoxing.ps1'
  Write-Info "Standalone CLI installed to: $Runner"
  if (Test-Path -LiteralPath $TempDir) {
    Remove-Item -Recurse -Force -LiteralPath $TempDir -ErrorAction SilentlyContinue
  }

  if ($ArgsToForward -and $ArgsToForward.Count -gt 0) {
    & $Runner @ArgsToForward
    return $LASTEXITCODE
  }

  [Console]::Error.WriteLine(@"

XiaoxingBot Gateway standalone CLI is ready!
Run one of the following commands to continue:

  # Preview a full from-scratch Web setup (no files/processes modified):
  & "$Runner" setup --mode web --dry-run

  # Install DSH Web + register loopback instance + install @xiaoxing/gateway + start:
  & "$Runner" setup --mode web --start

  # Preview Windows Desktop installation from verified official feed:
  & "$Runner" setup --mode desktop --dry-run

  # Discover existing DSH installations (read-only):
  & "$Runner" discover
"@)
} finally {
  if (Test-Path -LiteralPath $TempDir) {
    Remove-Item -Recurse -Force -LiteralPath $TempDir -ErrorAction SilentlyContinue
  }
}
return 0
} $ForwardArgs ($MyInvocation.MyCommand.CommandType -eq 'ExternalScript') | ForEach-Object {
  if ($_ -is [int]) {
    $global:LASTEXITCODE = $_
  } else {
    $_
  }
}
if ($MyInvocation.MyCommand.CommandType -eq 'ExternalScript' -and $LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
