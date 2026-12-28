param([switch]$OpenBrowser)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 18921
$url = "http://127.0.0.1:$port"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'node was not found on PATH.'
  exit 1
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri "$url/api/health" -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
  Write-Host "Port $port is already listening (pid $($listening[0].OwningProcess)). Not starting a duplicate."
  Write-Host $url
  if ($OpenBrowser) { Start-Process $url }
  exit 0
}

if (-not $env:P1_LLM_API_KEY) {
  $userKey = [Environment]::GetEnvironmentVariable('OPENSKYDIVE_API_KEY', 'User')
  if ($userKey) { $env:P1_LLM_API_KEY = $userKey }
}
if (-not $env:P1_LLM_BASE_URL) {
  $base = [Environment]::GetEnvironmentVariable('OPENSKYDIVE_API_BASE', 'User')
  $env:P1_LLM_BASE_URL = if ($base -match '^https://api\.codekey\.ai(/v1)?/?$') { $base } else { 'http://127.0.0.1:18911' }
}
if (-not $env:P1_RP_LLM_TIMEOUT_MS) { $env:P1_RP_LLM_TIMEOUT_MS = '30000' }
if (-not $env:P1_LLM_MODEL) { $env:P1_LLM_MODEL = 'gemini-helium' }
$env:PORT = "$port"

$proc = Start-Process -FilePath node -ArgumentList 'src/ui/mondstadt_rpg_server.mjs' `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru

$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  if ($proc.HasExited) { break }
  if (Test-Health) { $ok = $true; break }
}

if (-not $ok) {
  Write-Error "Server did not return HTTP 200 from /api/health within 10 seconds."
  exit 1
}
Write-Host "Ready (pid $($proc.Id)): $url"
if ($OpenBrowser) { Start-Process $url }
