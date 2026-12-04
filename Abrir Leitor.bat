@echo off
rem Abre o Leitor de PDF no Microsoft Edge (funciona sem internet).
start "" msedge "%~dp0index.html"
if errorlevel 1 start "" "%~dp0index.html"
