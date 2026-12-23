#Requires -Version 5.1
<#
.SYNOPSIS
  XiaoxingBot Gateway V1 — Windows PowerShell Standalone Bootstrapper.
.DESCRIPTION
  Runs on-demand without any resident daemon or IPC service.
  Works even when DeepSeek Harness is not installed, fails to boot, or
  @xiaoxing/gateway is not loaded. Locates a suitable Node.js runtime and
  forwards all arguments (or launches the interactive menu) via deploy/core/cli.mjs.
#>
[CmdletBinding()]
param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ForwardArgs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CliEntry = Join-Path $ScriptDir 'core\cli.mjs'

if (-not (Test-Path -LiteralPath $CliEntry)) {
  [Console]::Error.WriteLine("[xiaoxing] Missing shared core entry: $CliEntry")
  exit 2
}

function Resolve-NodeRuntime {
  if ($env:XIAOXING_NODE -and (Test-Path -LiteralPath $env:XIAOXING_NODE)) {
    return @{ Path = $env:XIAOXING_NODE; IsElectron = $false }
  }
  $dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
  $managedNode = Join-Path $dshHome 'xiaoxing\runtime\node\node.exe'
  if (Test-Path -LiteralPath $managedNode) {
    return @{ Path = $managedNode; IsElectron = $false }
  }
  $pathNode = Get-Command 'node' -ErrorAction SilentlyContinue
  if ($pathNode -and $pathNode.Source) {
    return @{ Path = $pathNode.Source; IsElectron = $false }
  }
  # Fallback to Desktop's Electron binary with ELECTRON_RUN_AS_NODE=1 when system node is absent.
  if ($env:LOCALAPPDATA) {
    $desktopExe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
    if (Test-Path -LiteralPath $desktopExe) {
      return @{ Path = $desktopExe; IsElectron = $true }
    }
  }
  return $null
}

$Runtime = Resolve-NodeRuntime
if (-not $Runtime) {
  [Console]::Error.WriteLine('[xiaoxing] Node.js runtime not found.')
  [Console]::Error.WriteLine('  - Install Node.js >= 24.22.3 (https://nodejs.org) or')
  [Console]::Error.WriteLine('  - Point $env:XIAOXING_NODE to a local node.exe / offline runtime archive.')
  exit 127
}

if ($Runtime.IsElectron) {
  $start = [System.Diagnostics.ProcessStartInfo]::new($Runtime.Path)
  $start.ArgumentList.Add($CliEntry)
  foreach ($arg in $ForwardArgs) { $start.ArgumentList.Add($arg) }
  $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  $start.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($start)
  $proc.WaitForExit()
  exit $proc.ExitCode
}

$RuntimeDir = Split-Path -Parent $Runtime.Path
if ($RuntimeDir -and ($env:PATH -notlike "$RuntimeDir;*")) {
  $env:PATH = "$RuntimeDir;$env:PATH"
}
& $Runtime.Path $CliEntry @ForwardArgs
exit $LASTEXITCODE
