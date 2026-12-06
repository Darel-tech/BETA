<#
.SYNOPSIS
Starts the BETA microservices on isolated loopback ports only.

.DESCRIPTION
Binds interpretability, blackbox and retrieval to 127.0.0.1 on ports 8001,
8002 and 8003. It refuses to start if a port is already in use, so it cannot
attach to a product-facing service.

Missing local .env files are created from their checked-in examples. This
script writes an ephemeral, non-personal INTERNAL_API_KEY to those local files
so the web app and services agree. No credential values are printed, embedded
in source control, or sent to the console. Provider, database and Hugging Face
credentials still need to be supplied locally for full service capability.
#>
[CmdletBinding()]
param(
  [string]$Python = "python"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$stateDir = Join-Path $repoRoot ".tmp"
$stateFile = Join-Path $stateDir "isolated-services.json"

$webEnv = Join-Path $repoRoot "apps/web/.env.local"
$webEnvExample = Join-Path $repoRoot "apps/web/.env.local.example"

$services = @(
  [pscustomobject]@{
    name = "interpretability"
    port = 8001
    workingDirectory = Join-Path $repoRoot "services/interpretability"
    arguments = @("-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "8001")
    envFile = Join-Path $repoRoot "services/interpretability/.env"
    envExample = Join-Path $repoRoot "services/interpretability/.env.example"
  },
  [pscustomobject]@{
    name = "blackbox"
    port = 8002
    workingDirectory = $repoRoot
    arguments = @("-m", "uvicorn", "services.blackbox.app:app", "--host", "127.0.0.1", "--port", "8002")
    envFile = Join-Path $repoRoot "services/blackbox/.env"
    envExample = Join-Path $repoRoot "services/blackbox/.env.example"
  },
  [pscustomobject]@{
    name = "retrieval"
    port = 8003
    workingDirectory = Join-Path $repoRoot "services/retrieval"
    arguments = @("scripts/run_local.py")
    envFile = Join-Path $repoRoot "services/retrieval/.env"
    envExample = Join-Path $repoRoot "services/retrieval/.env.example"
  }
)

$serviceUrls = @{
  "INTERPRETABILITY_SERVICE_URL" = "http://127.0.0.1:8001"
  "BLACKBOX_SERVICE_URL" = "http://127.0.0.1:8002"
  "RETRIEVAL_SERVICE_URL" = "http://127.0.0.1:8003"
}

function Assert-PortFree([int]$Port) {
  try {
    $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($listener) {
      throw "Port $Port is already in use. Stop the existing process before starting the isolated demo."
    }
  } catch [System.Management.Automation.CommandNotFoundException] {
    # Older Windows builds may not have Get-NetTCPConnection; netstat is enough.
    $lines = & netstat -ano | Select-String ":$Port\s+.*LISTENING"
    if ($lines) {
      throw "Port $Port is already in use. Stop the existing process before starting the isolated demo."
    }
  }
}

function New-EphemeralInternalKey {
  $provider = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $bytes = New-Object byte[] 32
    $provider.GetBytes($bytes)
    return -join ($bytes | ForEach-Object { $_.ToString("x2") })
  } finally {
    $provider.Dispose()
  }
}

function Ensure-LocalEnvFile([string]$Path, [string]$ExamplePath) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Copy-Item -LiteralPath $ExamplePath -Destination $Path
  }
}

function Set-EnvValue([string]$Path, [string]$Key, [string]$Value) {
  $lines = @()
  if (Test-Path -LiteralPath $Path -PathType Leaf) {
    $lines = @(Get-Content -LiteralPath $Path)
  }

  $pattern = "^\s*" + [regex]::Escape($Key) + "\s*=\s*.*$"
  $replacement = "$Key=$Value"
  $found = $false
  $updated = @(
    foreach ($line in $lines) {
      if ($line -match $pattern) {
        $found = $true
        $replacement
      } else {
        $line
      }
    }
  )

  if (-not $found) {
    $updated += $replacement
  }

  # Write without a BOM so python-dotenv reads the first key reliably.
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($Path, [string[]]$updated, $utf8NoBom)
}

function Wait-ForHealth([int]$Port) {
  for ($attempt = 0; $attempt -lt 20; $attempt += 1) {
    try {
      $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 2
      if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 400) {
        return $true
      }
    } catch {
      # Service may still be importing models. Retry quietly; no error body is printed.
    }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

foreach ($service in $services) {
  Assert-PortFree -Port $service.port
  if (-not (Test-Path -LiteralPath $service.workingDirectory -PathType Container)) {
    throw "Missing service directory: $($service.workingDirectory)"
  }
  if (-not (Test-Path -LiteralPath $service.envExample -PathType Leaf)) {
    throw "Missing env example: $($service.envExample)"
  }
}

if (-not (Test-Path -LiteralPath $webEnvExample -PathType Leaf)) {
  throw "Missing web env example: $webEnvExample"
}

# Local-only key. It is written to gitignored files and never displayed.
$sharedKey = New-EphemeralInternalKey

Ensure-LocalEnvFile -Path $webEnv -ExamplePath $webEnvExample
Set-EnvValue -Path $webEnv -Key "INTERNAL_API_KEY" -Value $sharedKey
foreach ($entry in $serviceUrls.GetEnumerator()) {
  Set-EnvValue -Path $webEnv -Key $entry.Key -Value $entry.Value
}

foreach ($service in $services) {
  Ensure-LocalEnvFile -Path $service.envFile -ExamplePath $service.envExample
  Set-EnvValue -Path $service.envFile -Key "INTERNAL_API_KEY" -Value $sharedKey
}

# Retrieval must stay on the isolated loopback port even if an old env file says otherwise.
Set-EnvValue -Path (Join-Path $repoRoot "services/retrieval/.env") -Key "HOST" -Value "127.0.0.1"
Set-EnvValue -Path (Join-Path $repoRoot "services/retrieval/.env") -Key "PORT" -Value "8003"

if (-not (Test-Path -LiteralPath $stateDir)) {
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
}

$started = @()
$startedAt = (Get-Date).ToUniversalTime().ToString("o")

foreach ($service in $services) {
  $oldHost = $env:HOST
  $oldPort = $env:PORT
  if ($service.name -eq "retrieval") {
    $env:HOST = "127.0.0.1"
    $env:PORT = [string]$service.port
  }
  try {
    $process = Start-Process -FilePath $Python -ArgumentList $service.arguments `
      -WorkingDirectory $service.workingDirectory -PassThru -WindowStyle Hidden
  } finally {
    $env:HOST = $oldHost
    $env:PORT = $oldPort
  }

  $started += [pscustomobject]@{
    name = $service.name
    port = $service.port
    pid = $process.Id
    health = "pending"
    startedAt = $startedAt
  }
}

foreach ($entry in $started) {
  if (Wait-ForHealth -Port $entry.port) {
    $entry.health = "reachable"
  } else {
    $entry.health = "not-ready"
  }
}

$started | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $stateFile -Encoding UTF8

"Started isolated services:"
$started | Format-Table name, port, pid, health -AutoSize | Out-String | Write-Output
"State file: $stateFile"

if (@($started | Where-Object { $_.health -ne "reachable" }).Count -gt 0) {
  Write-Warning "One or more services did not answer /health yet. Check the service logs; no credentials are shown here."
}
