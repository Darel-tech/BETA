<#
.SYNOPSIS
Stops only the processes started by start-isolated-services.ps1.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateFile = Join-Path $repoRoot ".tmp/isolated-services.json"

if (-not (Test-Path -LiteralPath $stateFile -PathType Leaf)) {
  "No isolated service state file found."
  return
}

$entries = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($entries -isnot [System.Array]) { $entries = @($entries) }

foreach ($entry in $entries) {
  $process = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -match "python") {
    Stop-Process -Id $entry.pid -Force
    "Stopped $($entry.name) (PID $($entry.pid))."
  } else {
    "Skipped $($entry.name) (PID $($entry.pid)): process is no longer running or is not Python."
  }
}

Remove-Item -LiteralPath $stateFile -Force
