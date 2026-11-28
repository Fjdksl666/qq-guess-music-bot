@echo off
chcp 65001 >nul
echo Stopping QQ guess-music bot...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'nodejs' -and $_.CommandLine -match 'src.index\.js' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('stopped PID ' + $_.ProcessId) }"
echo.
pause