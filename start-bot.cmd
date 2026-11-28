@echo off
chcp 65001 >nul
title QQ Guess Music Bot
cd /d "%~dp0"

set "NODE_HOME=C:\Users\Fjdksl\programme\nodejs"
set "FFBIN=C:\Users\Fjdksl\programme\FFmpeg\ffmpeg-master-latest-win64-gpl\bin"
set "PATH=%NODE_HOME%;%FFBIN%;%PATH%"
set "FFMPEG_PATH=%FFBIN%\ffmpeg.exe"
set "FFPROBE_PATH=%FFBIN%\ffprobe.exe"

echo Stopping any old instance...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'src.index\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"

echo Starting QQ guess-music bot...
"%NODE_HOME%\node.exe" src\index.js
echo.
echo Bot stopped.
pause
