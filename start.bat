@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Khong tim thay Node.js tren may. Vui long cai Node.js LTS tu https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [Setup] Lan chay dau tien: dang cai dat dependencies ^(npm install^)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install that bai.
    pause
    exit /b 1
  )
)

echo [Harness UI] Dang mo trinh duyet tai http://localhost:3456 ...
start /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://localhost:3456"
node server.js
pause
