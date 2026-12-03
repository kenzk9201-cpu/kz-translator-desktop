@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules" (
  echo 初次啟動正在安裝相依套件，請稍候...
  call npm install
)
echo 正在啟動 KZ翻譯 桌面常駐版...
call npm start
