# What is this?

升级 is a popular Chinese trick-taking playing card game, also known as tractor, finding friends, fighting for 100 points, 80 points, etc. Rules are available
[here](https://robertying.com/shengji/rules.html). Due to the COVID-19
shelter-in-place, I've been unable to play the this game in person... so
I figured an online version would be worthwhile.

# Usage:

```
cd frontend && yarn build && cd .. && cd backend && cargo run
```

The server is a self-contained static binary and does not terminate TLS. It
listens on 127.0.0.1:3030, and should only be exposed to an external network
behind a proxy that supports both HTTP and WebSocket protocols (only tested
with `nginx`).

# AI players

The lobby has an "AI players" section that can fill empty seats with
computer-controlled players:

- **Preset models**: five built-in models whose behavior is defined by weight
  files in `backend/ai_weights/` (random, cautious, aggressive, trump_hoarder,
  point_hunter). Weights are loaded from `AI_WEIGHTS_DIR` (or `./ai_weights`)
  when present, so they can be tweaked without recompiling; embedded copies
  are used as a fallback.
- **Uploaded models**: `POST /api/ai_weights` with `{"name": ..., "weights":
  {...}}` stores a custom weights file (persisted under `AI_UPLOAD_DIR`,
  default `./ai_uploads`). `GET /api/ai_models` lists all available models.
  All weights must be finite numbers in `0.0..=1.0`.
- **External agents**: choosing the "External agent (websocket)" model
  reserves a slot that a remote program can take over by joining the room over
  the normal game websocket (`/api`) with the slot's exact player name. The
  "Copy agent invite" button copies a text blob containing the lobby ID (room
  name), server URL, slot name, the wire protocol, and a zero-dependency
  Node.js example, so an agent can patch in and play live with no additional
  setup.

AI players act through the same action pipeline as humans; the server-side
driver applies their moves whenever it is their turn. All-AI lobbies start and
restart games automatically.

## Environment Variables

- `CORS_ALLOWED_ORIGINS`: Comma-separated list of allowed origins for CORS requests to the `/api/rpc` endpoint (e.g., `"https://example.com,https://app.example.com"`). Set to `"*"` to allow any origin (not recommended for production). If not set, defaults to allowing common localhost origins for development (`http://localhost:3000,http://localhost:3030,http://127.0.0.1:3000,http://127.0.0.1:3030`).

# Development

```
cd frontend && yarn watch
cd backend && cargo run --features dynamic
```

## Syncing types from Rust to Typescript

There are shared types in the Rust backend and the Typescript frontend; the `frontend/json-schema-bin/src/main.rs` file dumps the Rust types to JSON Schema, and the `yarn types` command will generate the Typescript types.

```
yarn types && yarn prettier --write && yarn lint --fix
```

## Generating JSON
A mapping of card data is generated from the server. It's checked in at
`src/generated/cards.json`. To update it, start up the server and run

```
yarn download-cards-json
```

## Prettier
To format frontend code:

```
# Dry-run/check
yarn prettier --check

# Fix files, will overwrite files
yarn prettier --write
```

## Lint
To run tslint:

```
cd frontend && yarn lint
```

And clippy:
```
cargo clippy
```

## Tests
To run tests:

### Frontend:
```
cd frontend && yarn test
```

### Backend:
```
cargo test
```

# Technical details
The entire state of each game is stored in the memory of the server process.
Restarting the game kicks all players, and games are automatically closed when
all players have disconnected. The bulk of the game logic is implemented in the
server, but players are expected to keep each other in check -- the server does
not validate moves in their entirety.

For simplicity, the game is written in Rust and Javascript, linking in Axum as
the WebSocket/HTTP server implementation and using React from a CDN.

# Known issues
- No mobile support
- Incomplete validity checking for forced-plays
- No player limit per game
- No overall player limit

# Play online!

[https://robertying.com/shengji/](https://robertying.com/shengji/)
