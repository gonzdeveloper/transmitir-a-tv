@echo off
setlocal
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Falta Node.js. Instalalo desde https://nodejs.org y volve a intentar.
  echo.
  pause
  exit /b 1
)

echo.
echo Iniciando Pantalla TV...
echo.
node server.js

echo.
echo El servidor termino. Revisa los mensajes de arriba.
pause
