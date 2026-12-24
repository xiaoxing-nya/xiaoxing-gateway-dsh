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
  # Interactive guided installation (default: install CLI + choose DSH stable/dev + plugin suite + auto-update):
  irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex
.EXAMPLE
  # Non-interactive one-command setup (DSH Web + full Xiaoxing suite + start):
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1))) setup --mode web --channel stable --plugins full --start
.EXAMPLE
  # Install standalone CLI only (skip interactive setup wizard):
  $env:XIAOXING_CLI_ONLY = '1'; irm https://raw.githubusercontent.com/xiaoxing-nya/xiaoxing-gateway-dsh/main/install.ps1 | iex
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
$RuntimeNodeDir = Join-Path $DshHome 'xiaoxing\runtime\node'
$ArchiveUrl = if ($env:XIAOXING_ARCHIVE_URL) { $env:XIAOXING_ARCHIVE_URL } else { "https://github.com/$Repo/archive/$Ref.zip" }
$AutoNode = if ($null -ne $env:XIAOXING_AUTO_NODE -and $env:XIAOXING_AUTO_NODE -ne '') { $env:XIAOXING_AUTO_NODE } else { '1' }
$NodeMirror = if ($env:XIAOXING_NODE_MIRROR) { $env:XIAOXING_NODE_MIRROR.TrimEnd('/') } else { 'https://nodejs.org/dist' }
$NodeVersion = if ($env:XIAOXING_NODE_VERSION) { $env:XIAOXING_NODE_VERSION } else { 'latest-v24.x' }

function Write-Info([string]$Msg) {
  [Console]::Error.WriteLine("[xiaoxing-install] $Msg")
}

function Get-FileFromSource([string]$Source, [string]$Dest) {
  $LocalPath = $null
  if ($Source -match '^file://') {
    $LocalPath = ([Uri]$Source).LocalPath
  } elseif ($Source -notmatch '^https?://') {
    $LocalPath = $Source
  }
  if ($LocalPath) {
    if (-not (Test-Path -LiteralPath $LocalPath)) {
      throw "Local file not found: $LocalPath"
    }
    Copy-Item -LiteralPath $LocalPath -Destination $Dest -Force
    return
  }
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  }
  Invoke-WebRequest -Uri $Source -OutFile $Dest -UseBasicParsing
}

function Test-NodeCompatible([string]$NodeExe) {
  try {
    $ver = (& $NodeExe -v 2>$null)
    if (-not $ver) { return $false }
    $clean = ($ver.Trim().TrimStart('v') -split '[-+]')[0]
    $parts = $clean.Split('.')
    if ($parts.Length -lt 3) { return $false }
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    $patch = [int]$parts[2]
    # Matches DSH engines.node: ^24.22.3 || >=26.13.1
    if ($major -eq 24) {
      return ($minor -gt 22) -or ($minor -eq 22 -and $patch -ge 3)
    }
    if ($major -eq 26) {
      return ($minor -gt 13) -or ($minor -eq 13 -and $patch -ge 1)
    }
    return $major -gt 26
  } catch {
    return $false
  }
}

function Install-PortableNode([string]$WorkDir) {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $target = "win-$arch"
  $nodeWork = Join-Path $WorkDir 'node'
  $nodeExtract = Join-Path $nodeWork 'extracted'
  $nodeZip = Join-Path $nodeWork 'node.zip'
  New-Item -ItemType Directory -Force -Path $nodeExtract | Out-Null

  if ($env:XIAOXING_NODE_ARCHIVE) {
    Write-Info "Installing portable Node.js from offline archive $($env:XIAOXING_NODE_ARCHIVE) ..."
    Get-FileFromSource $env:XIAOXING_NODE_ARCHIVE $nodeZip
  } else {
    $channel = $NodeVersion
    if ($channel -notmatch '^(latest-|v)') { $channel = "v$channel" }
    $shaUrl = "$NodeMirror/$channel/SHASUMS256.txt"
    $shaFile = Join-Path $nodeWork 'SHASUMS256.txt'
    Write-Info "Compatible Node.js (^24.22.3 || >=26.13.1) not found; resolving official portable Node.js ($target) from $shaUrl ..."
    Get-FileFromSource $shaUrl $shaFile

    $matchLine = Get-Content -LiteralPath $shaFile | Where-Object { $_ -match "  node-v[0-9]+\.[0-9]+\.[0-9]+-$target\.zip$" } | Select-Object -First 1
    if (-not $matchLine) {
      throw "Could not find a $target.zip entry in $shaUrl"
    }
    $tokens = ($matchLine.Trim() -split '\s+')
    $expectedSha = $tokens[0].ToLowerInvariant()
    $fileName = $tokens[1]
    $dlUrl = "$NodeMirror/$channel/$fileName"

    Write-Info "Downloading $fileName (isolated under $RuntimeNodeDir; no admin required) ..."
    Get-FileFromSource $dlUrl $nodeZip

    $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $nodeZip).Hash.ToLowerInvariant()
    if ($actualSha -ne $expectedSha) {
      throw "SHA-256 mismatch for $fileName (expected $expectedSha, got $actualSha)"
    }
    Write-Info "Verified SHA-256 checksum for $fileName."
  }

  Expand-Archive -LiteralPath $nodeZip -DestinationPath $nodeExtract -Force
  $sourceNode = $null
  if (Test-Path -LiteralPath (Join-Path $nodeExtract 'node.exe')) {
    $sourceNode = $nodeExtract
  } else {
    foreach ($sub in (Get-ChildItem -LiteralPath $nodeExtract -Directory)) {
      if (Test-Path -LiteralPath (Join-Path $sub.FullName 'node.exe')) {
        $sourceNode = $sub.FullName
        break
      }
    }
  }
  if (-not $sourceNode) {
    throw 'Extracted Node.js archive did not contain node.exe.'
  }

  $parentDir = Split-Path -Parent $RuntimeNodeDir
  New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
  $staging = "$RuntimeNodeDir.new.$PID"
  $backup = "$RuntimeNodeDir.old.$PID"
  if (Test-Path -LiteralPath $staging) { Remove-Item -Recurse -Force -LiteralPath $staging }
  if (Test-Path -LiteralPath $backup) { Remove-Item -Recurse -Force -LiteralPath $backup }
  Move-Item -LiteralPath $sourceNode -Destination $staging

  $newVer = (& (Join-Path $staging 'node.exe') -v).Trim()
  if (-not $newVer) {
    throw "Downloaded portable Node.js failed to execute ($staging\node.exe)."
  }

  if (Test-Path -LiteralPath $RuntimeNodeDir) {
    Move-Item -LiteralPath $RuntimeNodeDir -Destination $backup
  }
  try {
    Move-Item -LiteralPath $staging -Destination $RuntimeNodeDir
  } catch {
    if (Test-Path -LiteralPath $backup) {
      Move-Item -LiteralPath $backup -Destination $RuntimeNodeDir -ErrorAction SilentlyContinue
    }
    throw
  }
  if (Test-Path -LiteralPath $backup) {
    Remove-Item -Recurse -Force -LiteralPath $backup -ErrorAction SilentlyContinue
  }

  $env:XIAOXING_NODE = Join-Path $RuntimeNodeDir 'node.exe'
  $env:PATH = "$RuntimeNodeDir;$env:PATH"
  Write-Info "Portable Node.js $newVer installed to $RuntimeNodeDir"
}

function Ensure-NodeAvailable([string]$WorkDir) {
  if ($env:XIAOXING_NODE -and (Test-Path -LiteralPath $env:XIAOXING_NODE)) {
    $nodeDir = Split-Path -Parent $env:XIAOXING_NODE
    $env:PATH = "$nodeDir;$env:PATH"
    return
  }
  $managedNode = Join-Path $RuntimeNodeDir 'node.exe'
  if ((Test-Path -LiteralPath $managedNode) -and (Test-NodeCompatible $managedNode)) {
    $env:XIAOXING_NODE = $managedNode
    $env:PATH = "$RuntimeNodeDir;$env:PATH"
    return
  }
  $cmd = Get-Command 'node' -ErrorAction SilentlyContinue
  $npmCmd = Get-Command 'npm' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    if ((Test-NodeCompatible $cmd.Source) -and $npmCmd) { return }
    $ver = try { (& $cmd.Source -v).Trim() } catch { 'unknown' }
    if ($AutoNode -eq '0') {
      Write-Info "WARNING: System Node.js ($ver) or npm does not meet DSH requirement (^24.22.3 || >=26.13.1; XIAOXING_AUTO_NODE=0)."
      return
    }
    Write-Info "System Node.js ($ver) or npm is missing/older than DSH requirement (^24.22.3 || >=26.13.1); installing isolated portable Node.js 24..."
    Install-PortableNode $WorkDir
    return
  }
  if ($AutoNode -eq '0') {
    if ($env:LOCALAPPDATA) {
      $desktopExe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
      if (Test-Path -LiteralPath $desktopExe) { return }
    }
    throw 'Node.js (>= 24.22.3) was not found and XIAOXING_AUTO_NODE=0. Install Node.js from https://nodejs.org or set $env:XIAOXING_NODE.'
  }
  Install-PortableNode $WorkDir
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("xiaoxing-install-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
  Ensure-NodeAvailable $TempDir
  $ArchiveFile = Join-Path $TempDir 'gateway.zip'
  $ExtractDir = Join-Path $TempDir 'extracted'

  Write-Info "Fetching standalone CLI from $ArchiveUrl ..."
  Get-FileFromSource $ArchiveUrl $ArchiveFile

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

  $StagedRunner = Join-Path $SourceDeploy 'xiaoxing.ps1'
  $HasDryRun = $false
  if ($ArgsToForward) {
    foreach ($a in $ArgsToForward) {
      if ($a -eq '--dry-run') { $HasDryRun = $true; break }
    }
  }
  if ($HasDryRun) {
    Write-Info "Running preview (--dry-run) from temporary staging without modifying $CliDir or User PATH..."
    & $StagedRunner @ArgsToForward
    return $LASTEXITCODE
  }

  $CliOnly = ($env:XIAOXING_CLI_ONLY -eq '1')
  $NonInteractive = ($env:XIAOXING_NONINTERACTIVE -eq '1' -or $env:CI -eq 'true' -or $env:CI -eq '1')
  $HasInteractiveConsole = $false
  $WizardCompleted = $false
  if ((-not $ArgsToForward -or $ArgsToForward.Count -eq 0) -and -not $CliOnly -and -not $NonInteractive) {
    try {
      $HasInteractiveConsole = (-not [Console]::IsInputRedirected) -and (-not [Console]::IsOutputRedirected)
    } catch {
      $HasInteractiveConsole = $false
    }
    if ($HasInteractiveConsole) {
      Write-Info "Starting interactive installation wizard (staged preview before installing standalone CLI)..."
      $prevStaged = $env:XIAOXING_INSTALLER_STAGED
      $env:XIAOXING_INSTALLER_STAGED = '1'
      try {
        & $StagedRunner setup --interactive
        $wizExit = $LASTEXITCODE
      } finally {
        if ($null -eq $prevStaged) { Remove-Item Env:XIAOXING_INSTALLER_STAGED -ErrorAction SilentlyContinue }
        else { $env:XIAOXING_INSTALLER_STAGED = $prevStaged }
      }
      if ($wizExit -eq 10) { return 0 }
      if ($wizExit -ne 0) { return $wizExit }
      $WizardCompleted = $true
    }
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
  $CliMjs = Join-Path $TargetDeploy 'core\cli.mjs'
  $BinDir = Join-Path $DshHome 'xiaoxing\bin'
  $ShimCmd = Join-Path $BinDir 'xiaoxing.cmd'
  $ShimCreated = $false
  try {
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    $shimLines = @(
      '@echo off',
      'setlocal',
      'set "XX_HOME=%DSH_HOME%"',
      'if "%XX_HOME%"=="" set "XX_HOME=%USERPROFILE%\.dsh"',
      ('set "XX_CLI=' + $CliMjs + '"'),
      'if not "%XIAOXING_NODE%"=="" if exist "%XIAOXING_NODE%" (',
      '  for %%I in ("%XIAOXING_NODE%") do set "PATH=%%~dpI;%PATH%"',
      '  "%XIAOXING_NODE%" "%XX_CLI%" %*',
      '  exit /b %ERRORLEVEL%',
      ')',
      'if exist "%XX_HOME%\xiaoxing\runtime\node\node.exe" (',
      '  set "PATH=%XX_HOME%\xiaoxing\runtime\node;%PATH%"',
      '  "%XX_HOME%\xiaoxing\runtime\node\node.exe" "%XX_CLI%" %*',
      '  exit /b %ERRORLEVEL%',
      ')',
      'where node >nul 2>&1 && (',
      '  node "%XX_CLI%" %*',
      '  exit /b %ERRORLEVEL%',
      ')',
      ('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $Runner + '" %*'),
      'exit /b %ERRORLEVEL%'
    )
    [System.IO.File]::WriteAllText($ShimCmd, ($shimLines -join "`r`n") + "`r`n", [System.Text.UTF8Encoding]::new($false))
    $ShimCreated = $true
    if ($env:PATH -notlike "*$BinDir*") {
      $env:PATH = "$BinDir;$env:PATH"
    }
    if ($env:XIAOXING_NO_MODIFY_PATH -ne '1') {
      try {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $parts = @()
        if ($userPath) { $parts = $userPath.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' } }
        $existsInUserPath = $false
        foreach ($p in $parts) {
          if ($p.Trim().TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant()) {
            $existsInUserPath = $true
            break
          }
        }
        if (-not $existsInUserPath) {
          $nextPath = if ($parts.Count -gt 0) { ($parts + $BinDir) -join ';' } else { $BinDir }
          [Environment]::SetEnvironmentVariable('Path', $nextPath, 'User')
          Write-Info "Added $BinDir to User PATH for future terminals (portable Node stays isolated)."
        }
      } catch {}
    }
  } catch {}

  Write-Info "Standalone CLI installed to: $Runner"
  if ($ShimCreated) {
    Write-Info "CLI command shim created at: $ShimCmd"
  }
  if (Test-Path -LiteralPath $TempDir) {
    Remove-Item -Recurse -Force -LiteralPath $TempDir -ErrorAction SilentlyContinue
  }

  if ($ArgsToForward -and $ArgsToForward.Count -gt 0) {
    & $Runner @ArgsToForward
    return $LASTEXITCODE
  }

  if ($WizardCompleted) {
    return 0
  }

  if (-not $CliOnly) {
    Write-Info "No interactive console detected (or non-interactive mode active); standalone CLI is installed."
  }

  $DisplayCmd = if ($ShimCreated) { 'xiaoxing' } else { "& `"$Runner`"" }
  [Console]::Error.WriteLine(@"

XiaoxingBot Gateway standalone CLI is ready!
Run one of the following commands to continue:

  # Launch the interactive installation wizard (choose DSH stable/dev, plugin suite & auto-update):
  $DisplayCmd setup --interactive

  # Non-interactive setup (DSH Web stable + full Xiaoxing suite + start):
  $DisplayCmd setup --mode web --channel stable --plugins full --start

  # Preview Windows Desktop installation from verified official feed:
  $DisplayCmd setup --mode desktop --channel stable --plugins full --dry-run

  # Discover existing DSH installations (read-only):
  $DisplayCmd discover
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
