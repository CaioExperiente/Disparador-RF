@echo off
cd /d "%~dp0"
set "USAR_WEB=1"
rem Para ver o navegador do WhatsApp Web (diagnostico), tire o "rem" da linha abaixo:
rem set "VER_NAVEGADOR=1"
set "CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe"
start "" powershell -WindowStyle Hidden -Command "Start-Sleep 6; Start-Process '%CHROME_PATH%' 'http://localhost:3000'"
node server.js
pause
