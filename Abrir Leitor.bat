@echo off
rem Abre o Leitor de PDF (funciona sem internet).
rem Liga um pequeno servidor local, necessario para a voz neural offline (Piper).
rem Se o servidor nao puder ser ligado, abre o leitor direto do disco (sem a voz neural).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0iniciar.ps1"
if errorlevel 1 (
  start "" msedge "%~dp0index.html"
  if errorlevel 1 start "" "%~dp0index.html"
)
