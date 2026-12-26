@echo off
setlocal
cd /d C:\Users\cael\Desktop\shengji

rem Stop any already-running game server so port 3030 is free.
taskkill /IM shengji.exe /F >nul 2>&1

rem Start the game server (serves frontend/dist on port 3030).
cd backend
set DUMP_PATH=C:\Users\cael\Desktop\shengji\state_dump.json
set MESSAGE_PATH=C:\Users\cael\Desktop\shengji\message_dump.json
start "shengji server" ..\target\release\shengji.exe
cd ..

rem Start the Cloudflare tunnel for https://shengji.cael.me
rem (if a tunnel is already running, this window will show an error and the
rem  existing tunnel keeps working — the site stays up either way).
start "cloudflared tunnel" "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --config C:\Users\cael\Desktop\shengji\cloudflared-config.yml run

echo.
echo Shengji is starting.
echo   Public URL: https://shengji.cael.me
echo   Local URL:  http://localhost:3030
echo.
echo Keep the two new windows open. Run stop-public.bat to take the site down.
