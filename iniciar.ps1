# Inicia o servidor local (se ainda não estiver rodando) e abre o leitor no navegador.
$port = 8765
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = "http://localhost:$port/index.html"

function Test-Leitor {
  try { (Invoke-WebRequest -UseBasicParsing "http://localhost:$port/ping" -TimeoutSec 1).Content -eq 'ok' } catch { $false }
}

if (-not (Test-Leitor)) {
  Start-Process powershell -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$here\servidor.ps1`"", '-Port', $port)
  for ($i = 0; $i -lt 20 -and -not (Test-Leitor); $i++) { Start-Sleep -Milliseconds 400 }
}

if (Test-Leitor) {
  try { Start-Process msedge $url } catch { Start-Process $url }
  exit 0
}
exit 1   # o .bat abre o arquivo direto (sem voz neural offline)
