# Hosting shengji.cael.me via Cloudflare Tunnel

The game is self-hosted from this PC: a release build of the Rust server on
port 3030 plus a `cloudflared` tunnel that exposes it at
**https://shengji.cael.me**. The site is reachable only while this PC is on
and both processes are running.

## Daily use

- **Start**: double-click `start-public.bat` (or run it from a terminal). It
  starts the game server and the tunnel in two new windows.
- **Stop**: run `stop-public.bat`, or close the two windows.
- Local play always works at http://localhost:3030 while the server runs.

## One-time setup (already done unless noted)

1. `cloudflared` is installed (`C:\Program Files (x86)\cloudflared\cloudflared.exe`)
   and `cael.me` is a zone on Cloudflare.
2. Authenticate cloudflared with your Cloudflare account (browser flow,
   run once per machine):
   ```
   "C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel login
   ```
   This writes `~/.cloudflared/cert.pem`.
3. Create the tunnel and route the hostname (run once):
   ```
   cloudflared tunnel create shengji
   cloudflared tunnel route dns shengji shengji.cael.me
   ```
   `tunnel create` prints the tunnel ID and writes
   `~/.cloudflared/<tunnel-id>.json` (the credentials file — keep it private).
4. `cloudflared-config.yml` (repo root) points the tunnel at the local server:
   ```yaml
   tunnel: <tunnel-id>
   credentials-file: C:\Users\cael\.cloudflared\<tunnel-id>.json
   ingress:
     - hostname: shengji.cael.me
       service: http://localhost:3030
     - service: http_status:404
   ```
   Websocket traffic (`/api`) works through the tunnel with no extra config.

## Builds

- **Server** (after Rust changes):
  `cargo build --release -p shengji --features dynamic`
  The `dynamic` feature makes the server serve `frontend/dist` from disk
  (relative to the `backend/` working directory), so frontend rebuilds do not
  require a server rebuild.
- **Frontend** (after TS/JS/CSS changes):
  `cd frontend && PATH="/c/Users/cael/bin:$PATH" corepack yarn build`
  Then restart the server (stop-public.bat + start-public.bat).

## State and data

- `state_dump.json` / `message_dump.json` (repo root) hold persistent game
  state; the server loads them on start and writes them periodically. Back up
  these files if you care about existing rooms.
- Uploaded AI models live in each visitor's own browser (IndexedDB), never on
  the server. Built-in models ship inside `frontend/dist/models/`.

## Notes

- The server has no accounts: anyone with the link can create or join rooms,
  which is the intent for a public game site.
- `stop-public.bat` stops only the shengji tunnel (matched by its config
  path); other tunnels you run are left alone.
