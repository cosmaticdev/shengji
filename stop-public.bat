@echo off
rem Stops the Shengji game server and ONLY the shengji cloudflared tunnel
rem (other tunnels you run, e.g. cosmatic.dev / medalintel, are left alone).
taskkill /IM shengji.exe /F >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='cloudflared.exe'\" | Where-Object { $_.CommandLine -like '*shengji*cloudflared-config.yml*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo Stopped the Shengji server and the shengji tunnel.
