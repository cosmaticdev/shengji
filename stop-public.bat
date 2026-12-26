@echo off
rem Stops the Shengji game server and the cloudflared tunnel.
rem Note: this kills ALL cloudflared.exe processes, including any other
rem tunnels you may be running.
taskkill /IM shengji.exe /F >nul 2>&1
taskkill /IM cloudflared.exe /F >nul 2>&1
echo Stopped the Shengji server and the cloudflared tunnel.
