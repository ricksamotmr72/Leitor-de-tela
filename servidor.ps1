# Servidor local do Leitor de PDF (só responde neste computador: http://localhost).
# Necessário para a voz neural offline (o navegador não carrega o motor de voz a partir de file://).
# Desliga sozinho após 15 minutos sem nenhuma página do leitor aberta.
param([int]$Port = 8765, [int]$IdleMinutes = 15)

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() } catch { Write-Host "Porta $Port ocupada ou indisponível."; exit 1 }

$mime = @{
  '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.mjs' = 'text/javascript; charset=utf-8'
  '.css' = 'text/css; charset=utf-8'; '.json' = 'application/json; charset=utf-8'; '.wasm' = 'application/wasm'
  '.onnx' = 'application/octet-stream'; '.data' = 'application/octet-stream'; '.txt' = 'text/plain; charset=utf-8'
  '.png' = 'image/png'; '.svg' = 'image/svg+xml'; '.ico' = 'image/x-icon'; '.pdf' = 'application/pdf'
}
$lastHit = Get-Date

while ($listener.IsListening) {
  $pending = $listener.BeginGetContext($null, $null)
  while (-not $pending.AsyncWaitHandle.WaitOne(30000)) {
    if (((Get-Date) - $lastHit).TotalMinutes -ge $IdleMinutes) { $listener.Stop(); exit 0 }
  }
  $ctx = $listener.EndGetContext($pending)
  $lastHit = Get-Date
  $req = $ctx.Request; $res = $ctx.Response
  try {
    # Obs.: sem cabeçalhos de isolamento (COOP/COEP): com eles o motor de voz trava ao iniciar.
    $path = [Uri]::UnescapeDataString($req.Url.AbsolutePath)
    if ($path -eq '/ping') {
      $bytes = [Text.Encoding]::UTF8.GetBytes('ok'); $res.ContentType = 'text/plain'
      $res.OutputStream.Write($bytes, 0, $bytes.Length); continue
    }
    if ($path -eq '/') { $path = '/index.html' }
    $file = [IO.Path]::GetFullPath((Join-Path $root $path.TrimStart('/')))
    # não serve nada fora da pasta do leitor
    if (-not $file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path $file -PathType Leaf)) {
      $res.StatusCode = 404; continue
    }
    $ext = [IO.Path]::GetExtension($file).ToLowerInvariant()
    $res.ContentType = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { 'application/octet-stream' }
    # arquivos grandes (voz, motor) ficam no cache do navegador; o resto é sempre atualizado
    $res.Headers.Add('Cache-Control', $(if ($ext -in '.onnx', '.data', '.wasm') { 'max-age=604800' } else { 'no-cache' }))
    if ($req.HttpMethod -eq 'HEAD') { $res.ContentLength64 = (Get-Item $file).Length; continue }
    $fs = [IO.File]::OpenRead($file)
    try { $res.ContentLength64 = $fs.Length; $fs.CopyTo($res.OutputStream) } finally { $fs.Dispose() }
  } catch {
    try { $res.StatusCode = 500 } catch { }
  } finally {
    try { $res.OutputStream.Close() } catch { }
  }
}
