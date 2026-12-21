@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 找不到 Node.js，請先到 https://nodejs.org 安裝 LTS 版，再重新執行。
  pause
  exit /b
)
if not exist node_modules (
  echo 第一次執行，正在安裝套件...
  call npm install --no-audit --no-fund
)
start "" cmd /c "timeout /t 2 >nul & start http://localhost:3000/host"
node server.js
pause
