$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

function Test-Port([int]$Port) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $r = $c.BeginConnect('127.0.0.1', $Port, $null, $null)
    if ($r.AsyncWaitHandle.WaitOne(500)) { $c.EndConnect($r); $c.Close(); return $true }
    $c.Close(); return $false
  } catch { return $false }
}

function Ensure-File([string]$Path, [string]$Template) {
  if (-not (Test-Path $Path)) {
    Copy-Item $Template $Path
    Write-Host "[init] created $Path"
  }
}

New-Item -ItemType Directory -Force -Path (Join-Path $Root 'logs') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Root 'state') | Out-Null

Ensure-File (Join-Path $Root 'config.json') (Join-Path $Root 'config.example.json')
Ensure-File (Join-Path $Root 'doubao-proxy\doubao-config.json') (Join-Path $Root 'doubao-proxy\doubao-config.example.json')

# 1) doubao-proxy :8791
if (-not (Test-Port 8791)) {
  Start-Process -FilePath 'node' -ArgumentList 'doubao-proxy/server.mjs' -WorkingDirectory $Root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $Root 'logs\doubao-proxy.log') `
    -RedirectStandardError  (Join-Path $Root 'logs\doubao-proxy.err.log') | Out-Null
  Write-Host '[start] doubao-proxy on :8791'
} else { Write-Host '[skip] doubao-proxy already on :8791' }

# 2) workbuddy-api-proxy :3088
$WB = Join-Path $Root 'workbuddy-api-proxy'
if (-not (Test-Path (Join-Path $WB 'src\index.js'))) {
  Write-Host '[init] pulling workbuddy-api-proxy submodule...'
  git -C $Root submodule update --init workbuddy-api-proxy | Out-Null
}
if (-not (Test-Path (Join-Path $WB 'node_modules'))) {
  Write-Host '[init] installing workbuddy-api-proxy deps...'
  Push-Location $WB; npm install --no-audit --no-fund | Out-Null; Pop-Location
}
if (-not (Test-Port 3088)) {
  Start-Process -FilePath 'node' -ArgumentList 'src/index.js' -WorkingDirectory $WB -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $Root 'logs\workbuddy-proxy.log') `
    -RedirectStandardError  (Join-Path $Root 'logs\workbuddy-proxy.err.log') | Out-Null
  Write-Host '[start] workbuddy-api-proxy on :3088'
} else { Write-Host '[skip] workbuddy-api-proxy already on :3088' }

# Wait for WorkBuddy to generate its gateway key on first boot
Start-Sleep -Seconds 2
$keyFile = Join-Path $WB '.gateway\api_keys.json'
if (Test-Path $keyFile) {
  try {
    $wbKey = (Get-Content $keyFile -Raw | ConvertFrom-Json).keys[0].token_plain
    $cfgPath = Join-Path $Root 'config.json'
    $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
    if ($wbKey -and $cfg.providers.workbuddy.apiKey -ne $wbKey) {
      $cfg.providers.workbuddy.apiKey = $wbKey
      ($cfg | ConvertTo-Json -Depth 20) | Set-Content -Path $cfgPath -Encoding UTF8
      Write-Host '[sync] config.json workbuddy.apiKey updated'
    }
  } catch { Write-Host "[warn] could not sync workbuddy key: $($_.Exception.Message)" }
}

# 3) pool gateway :8799
if (-not (Test-Port 8799)) {
  Start-Process -FilePath 'node' -ArgumentList 'pool.mjs' -WorkingDirectory $Root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $Root 'logs\pool.log') `
    -RedirectStandardError  (Join-Path $Root 'logs\pool.err.log') | Out-Null
  Write-Host '[start] credit-hub pool on :8799'
} else { Write-Host '[skip] credit-hub pool already on :8799' }

# Verify
$ok = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Port 8799) {
    try {
      $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8799/health' -TimeoutSec 2
      if ($h.ok) { $ok = $true; break }
    } catch {}
  }
}
if (-not $ok) { Write-Host '[error] pool gateway failed to become healthy; check logs\pool.err.log' -ForegroundColor Red; exit 1 }

$cfg = Get-Content (Join-Path $Root 'config.json') -Raw | ConvertFrom-Json
$poolKey = $cfg.poolApiKey
$doubaoKey = (Get-Content (Join-Path $Root 'doubao-proxy\doubao-config.json') -Raw | ConvertFrom-Json).apiKey
$wbKey = ''
if (Test-Path $keyFile) { try { $wbKey = (Get-Content $keyFile -Raw | ConvertFrom-Json).keys[0].token_plain } catch {} }

Write-Host ''
Write-Host '================ credit-hub ready ================' -ForegroundColor Green
Write-Host 'Claude Code / Anthropic-compatible client:'
Write-Host '  ANTHROPIC_BASE_URL = http://127.0.0.1:8799'
Write-Host "  ANTHROPIC_API_KEY  = $poolKey"
Write-Host '  models             = pool-main | pool-fast | pool-minimax'
Write-Host ''
Write-Host 'Endpoints:'
Write-Host "  pool gateway       = http://127.0.0.1:8799"
Write-Host "  pool admin UI      = http://127.0.0.1:8799/ui?key=$poolKey"
Write-Host "  doubao-proxy       = http://127.0.0.1:8791  (key: $doubaoKey)"
Write-Host "  workbuddy-proxy    = http://127.0.0.1:3088  (key: $wbKey)"
Write-Host '=================================================='
