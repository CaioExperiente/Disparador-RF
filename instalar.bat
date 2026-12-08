@echo off
cd /d "%~dp0"
set PUPPETEER_SKIP_DOWNLOAD=true
call npm install
echo.
echo Instalacao concluida. Agora use o iniciar.bat
pause
