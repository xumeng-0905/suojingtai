@echo off
chcp 65001 >nul
title 锁镜台 - 请保持这个窗口开着
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  node server.js
) else (
  echo.
  echo 没找到 Node.js。
  echo 去 https://nodejs.org 下载 LTS 版本，一路下一步装完，再双击本文件。
  echo 或者什么都不装，直接双击 dist\index.html 用纯静态版。
  echo.
)
pause
