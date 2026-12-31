$ErrorActionPreference = 'SilentlyContinue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

foreach ($port in 8799, 8791, 3088) {
  $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') {
      Stop-Process -Id $p.Id -Force
      Write-Host "[stop] $($p.ProcessName) (pid $($p.Id)) on :$port"
    }
  }
}
Write-Host '[done] credit-hub services stopped'
