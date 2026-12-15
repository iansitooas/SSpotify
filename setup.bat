@echo off
title SSpotify — Instalador y Configuracion Automatica
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
if errorlevel 1 (
  echo.
  echo [!] Ocurrio un error durante la instalacion. Revisa el mensaje de arriba.
  pause
)
