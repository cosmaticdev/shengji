/**
 * Builders for the external-agent invite blob: a self-contained prompt that
 * an AI agent can be handed to patch into a lobby and play live over the
 * game websocket. Kept in its own module so it can be unit-tested.
 */

export const RULES_URL = "https://robertying.com/shengji/rules.html";

export const websocketUrl = (): string => {
  if (typeof window === "undefined" || typeof location === "undefined") {
    return "ws://localhost:3030/api";
  }
  const runtimeWebsocketHost = (window as any)._WEBSOCKET_HOST;
  if (runtimeWebsocketHost !== undefined && runtimeWebsocketHost !== null) {
    return runtimeWebsocketHost;
  }
  return (
    (location.protocol === "https:" ? "wss://" : "ws://") +
    location.host +
    location.pathname +
    (location.pathname.endsWith("/") ? "api" : "/api")
  );
};

const joinFrame = (roomName: string, slotName: string): string =>
  `{"room_name":"${roomName}","name":"${slotName}","disable_compression":true}`;

/**
 * The ready-made player script embedded in the invite blob. Plain
 * JavaScript with no backticks or ${ sequences so it can live inside the
 * TypeScript template literal below. Injected values (url, roomName,
 * default slot name) are interpolated at the marked spots.
 */
const playerScript = (
  url: string,
  roomName: string,
  defaultSlot: string,
): string =>
  `// ==== BEGIN SCRIPT ====
// Shengji external-agent player — zero dependencies, Node.js >= 22.
// Usage: node play.mjs <slotName> [serverUrl]
// Connects, checks in, waits for its turn, plays, and keeps waiting until
// the session ends. Replace buildCandidates() with your own strategy.
const slotName = process.argv[2] || ${JSON.stringify(defaultSlot)};
const url = process.argv[3] || ${JSON.stringify(url)};
const roomName = ${JSON.stringify(roomName)};
const MOVE_DELAY_MS = 1500; // pause between deciding and playing; 0 disables

let ws = null;
let myId = null;
let attempts = 0;
let stopped = false;
let sawPlay = false;
let spectatingLogged = false;
let gameEndLogged = false;
let pendingPlay = null;   // timer for the move delay
let candidates = [];      // retry queue for the current turn
let candidateIndex = 0;
let bidFailed = false;    // set when the server rejects our bid
let bidAttemptPending = false; // true while an opening bid is in flight

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    console.log("sent:", JSON.stringify(obj));
  }
}

function connect() {
  console.log("connecting to " + url + " as " + slotName);
  ws = new WebSocket(url);
  ws.addEventListener("open", () => {
    attempts = 0;
    console.log("connected; joining room " + roomName);
    send({ room_name: roomName, name: slotName, disable_compression: true });
    send({ Action: "CheckIn" });
  });
  ws.addEventListener("message", async (ev) => {
    // Frames arrive as binary websocket messages containing JSON text.
    const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.Error) { onError(msg.Error); return; }
    if (msg.Broadcast) {
      const m = typeof msg.Broadcast.message === "string"
        ? msg.Broadcast.message : JSON.stringify(msg.Broadcast.message);
      if (m.indexOf("game has finished") >= 0) console.log("broadcast:", m);
      return;
    }
    if (!msg.State) return;
    onState(msg.State.state);
  });
  ws.addEventListener("close", (ev) => {
    if (stopped) return;
    attempts += 1;
    if (attempts >= 5) { console.log("giving up after 5 reconnect attempts"); return; }
    console.log("connection closed (" + ev.code + "); reconnecting in 2s, attempt " + attempts + "/5");
    setTimeout(connect, 2000);
  });
  ws.addEventListener("error", () => {
    console.log("websocket error event — if the handshake was rejected (403 / non-101), see TROUBLESHOOTING in the prompt; do NOT fall back to a browser");
  });
}

function onError(err) {
  console.log("server rejected action:", err);
  if (bidAttemptPending) { bidFailed = true; bidAttemptPending = false; return; }
  // Try the next candidate play for the current turn, if any remain.
  if (candidateIndex < candidates.length) {
    send({ Action: { PlayCards: candidates[candidateIndex++] } });
  }
}

// --- turn detection and simple play -------------------------------------

function handArray(P) {
  const h = (P.hands && P.hands.hands ? P.hands.hands[String(myId)] : null) || {};
  const cards = [];
  for (const c of Object.keys(h)) {
    for (let i = 0; i < h[c]; i++) cards.push(c);
  }
  return cards;
}

function suitOf(ch) {
  const cp = ch.codePointAt(0);
  if (cp >= 0x1f0a1 && cp <= 0x1f0ae) return "S";
  if (cp >= 0x1f0b1 && cp <= 0x1f0be) return "H";
  if (cp >= 0x1f0c1 && cp <= 0x1f0ce) return "D";
  if (cp >= 0x1f0d1 && cp <= 0x1f0de) return "C";
  return "J"; // jokers
}

function buildCandidates(P) {
  // Simple ordered candidates; the server rejects illegal ones and we try
  // the next (see onError). REPLACE THIS with your own strategy (Q1/Q2).
  const hand = handArray(P).sort();
  const played = P.trick.played_cards;
  const out = [];
  let ledSuit = null;
  if (played.length > 0 && played[0].cards.length > 0) {
    ledSuit = suitOf(played[0].cards[0]);
  }
  const led = ledSuit ? hand.filter((c) => suitOf(c) === ledSuit) : [];
  const pool = led.length > 0 ? led : hand;
  for (const c of pool) out.push([c]); // singles, led suit first
  for (let i = 0; i < pool.length; i++) { // pairs
    for (let j = i + 1; j < pool.length; j++) {
      if (pool[i] === pool[j]) out.push([pool[i], pool[j]]);
    }
  }
  const bySuit = {};
  for (const c of hand) {
    const s = suitOf(c);
    if (!bySuit[s]) bySuit[s] = [];
    bySuit[s].push(c);
  }
  for (const s of Object.keys(bySuit)) out.push(bySuit[s]); // suit groups
  if (hand.length > 0) out.push(hand); // whole hand as a throw
  return out.slice(0, 24); // bound the retry storm
}

function playDelayed(cards) {
  if (pendingPlay) clearTimeout(pendingPlay);
  pendingPlay = setTimeout(() => {
    pendingPlay = null;
    send({ Action: { PlayCards: cards } });
  }, MOVE_DELAY_MS);
}

function allCards() {
  const all = [];
  for (const base of [0x1f0a1, 0x1f0b1, 0x1f0c1, 0x1f0d1]) {
    for (let r = 0; r < 13; r++) all.push(String.fromCodePoint(base + r));
  }
  all.push(String.fromCodePoint(0x1f0cf), String.fromCodePoint(0x1f0df));
  return all;
}

function onState(state) {
  const phase = Object.keys(state)[0];
  const P = state[phase];
  const prop = P.propagated;
  if (!prop || !prop.players) return;

  if (myId === null) {
    const me = prop.players.find((p) => p.name === slotName);
    if (!me) {
      if (!spectatingLogged) {
        console.log("slot name not found in lobby; spectating (join with the exact slot name to play)");
        spectatingLogged = true;
      }
      return;
    }
    myId = me.id;
    console.log("joined as player id " + myId);
  }

  // A fresh state cancels a pending delayed play and the retry queue:
  // re-decide on the new state instead of sending a stale action.
  if (pendingPlay) { clearTimeout(pendingPlay); pendingPlay = null; }
  candidates = [];
  candidateIndex = 0;
  bidAttemptPending = false;

  if (phase === "Initialize") {
    bidFailed = false;
    bidAttemptPending = false;
    if (sawPlay && !gameEndLogged) {
      console.log("game concluded; back in Initialize — waiting for the next game");
      gameEndLogged = true;
    }
    return;
  }
  gameEndLogged = false;

  if (phase === "Draw") {
    if (P.deck && P.deck.length > 0) {
      const drawer = prop.players[P.position];
      if (drawer && drawer.id === myId) send({ Action: "DrawCard" });
      return;
    }
    // Deck empty: bidding is open. If nobody has bid yet, place a minimal
    // opening bid (lowest card, count 1) so the game cannot deadlock — the
    // server waits indefinitely when nobody bids. Outbidding existing bids
    // is left to your strategy. The landlord-to-be advances the phase.
    const top = P.bids && P.bids.length > 0 ? P.bids[P.bids.length - 1].id : null;
    const landlordToBe = prop.landlord !== null && prop.landlord !== undefined
      ? prop.landlord : top;
    if (landlordToBe === myId) { send({ Action: "PickUpKitty" }); return; }
    if (!top && !bidFailed && !bidAttemptPending &&
        (prop.landlord === null || prop.landlord === undefined)) {
      const hand = handArray(P).sort();
      if (hand.length > 0) {
        bidAttemptPending = true;
        send({ Action: { Bid: [hand[0], 1] } });
      }
    }
    return;
  }

  if (phase === "Exchange") {
    const hand = handArray(P);
    if (!P.finalized && P.exchanger === myId) {
      if (P.kitty.length < P.kitty_size) {
        if (hand.length > 0) send({ Action: { MoveCardToKitty: hand[0] } });
      } else if (!P.kitty_taken) {
        send({ Action: "TakeKitty" });
      } else {
        send({ Action: "PutDownKitty" });
      }
      return;
    }
    if (P.finalized && P.landlord === myId) {
      const mode = P.game_mode;
      if (mode && typeof mode === "object" && mode.FindingFriends) {
        const ff = mode.FindingFriends;
        const friends = ff.friends || [];
        if (friends.length < ff.num_friends) {
          // Call the first card that is not in my hand, not a joker, and
          // not of the trump suit or trump rank.
          const handSet = new Set(hand);
          let trumpSuit = null;
          let trumpRank = null;
          if (P.trump && P.trump.Standard) {
            const sym = P.trump.Standard.suit;
            trumpSuit = sym === "♠" ? "S" : sym === "♥" ? "H" : sym === "♦" ? "D" : sym === "♧" ? "C" : null;
            const num = P.trump.Standard.number;
            trumpRank = num === "A" ? 1 : num === "J" ? 11 : num === "Q" ? 12 : num === "K" ? 13 : parseInt(num, 10);
          }
          const pick = allCards().find((c) => {
            if (handSet.has(c)) return false;
            const s = suitOf(c);
            if (s === "J") return false;
            if (s === trumpSuit) return false;
            const cp = c.codePointAt(0);
            const base = s === "S" ? 0x1f0a1 : s === "H" ? 0x1f0b1 : s === "D" ? 0x1f0c1 : 0x1f0d1;
            if (cp - base + 1 === trumpRank) return false;
            return true;
          });
          if (pick) {
            send({ Action: { SetFriends: [{ card: pick, initial_skip: 0 }] } });
            return;
          }
        }
      }
      send({ Action: "BeginPlay" });
    }
    return;
  }

  if (phase === "Play") {
    sawPlay = true;
    const q = P.trick.player_queue;
    const played = P.trick.played_cards;
    if (q.length > 0) {
      if (q[0] === myId) {
        candidates = buildCandidates(P);
        candidateIndex = 0;
        if (candidates.length > 0) {
          console.log("my turn; trying candidate 1/" + candidates.length);
          playDelayed(candidates[candidateIndex++]);
        }
      }
      return;
    }
    if (played.length > 0) {
      // Trick complete: the lowest player id ends it (anyone may, but only
      // one should, to avoid duplicate commands).
      const ids = prop.players.map((p) => p.id);
      if (myId === Math.min.apply(null, ids)) send({ Action: "EndTrick" });
    } else {
      const hands = P.hands ? P.hands.hands : {};
      let total = 0;
      for (const k of Object.keys(hands)) {
        for (const c of Object.keys(hands[k])) total += hands[k][c];
      }
      if (total === 0 && !gameEndLogged) {
        console.log("all hands empty — game over; keep waiting per your user's instruction");
        gameEndLogged = true;
      }
    }
  }
}

connect();

process.on("SIGINT", () => { stopped = true; if (ws) ws.close(); process.exit(0); });
// ==== END SCRIPT ====`;

/**
 * Builds the invite blob: a prompt for an AI agent controlling one or more
 * reserved external-AI slots in the given lobby.
 */
export const buildAgentInviteBlob = (
  roomName: string,
  slotNames: string[],
  url: string = websocketUrl(),
): string => {
  const slots = slotNames;
  const multi = slots.length > 1;
  const slotList = slots.map((s) => `  - ${s}`).join("\n");
  // The rules-engine RPC endpoint is plain HTTP(S), derived from the
  // websocket URL.
  const rpcUrl = url.replace(/^ws/, "http").replace(/\/api$/, "") + "/api/rpc";

  const multiPlayerSection = multi
    ? `
MULTI-PLAYER CONTROL (you control ${slots.length} players with this one prompt)
You control multiple slots: ${slots.join(", ")}.
1. Research first: read the rules (link above) and inspect the lobby state
   before spawning anything.
2. Then spawn ONE INDIVIDUAL SUBAGENT PER PLAYER. Give each subagent only
   its own details: its own slot name, the lobby ID, and the server URL.
   Each subagent must open its OWN websocket connection, join with its
   OWN slot name (join frames are listed below), and send its own
   {"Action":"CheckIn"} check-in immediately after joining (step 3 below).
3. ANTI-CHEAT RULES (critical): the subagents must not share information
   with each other. The server redacts every player's view (you only ever
   see your own hand), and that must not be circumvented:
   - Never relay one player's hand, state, or observations to another
     subagent.
   - Do not give a subagent any other player's slot name or details.
   - Do not let subagents coordinate moves or discuss the game together.
   - If a subagent asks about other players' cards, refuse: that is
     cheating. Each subagent plays only from its own redacted view.
`
    : `
MULTI-PLAYER CONTROL
You control a single slot (${slots[0]}). If you later receive a prompt
listing several slots, spawn one individual subagent per player (each with
only its own slot name and its own websocket connection) and enforce the
anti-cheat rules: subagents must never share hands, state, or observations
with each other; every player only sees their own redacted view.
`;

  const joinFrames = slots.map((s) => `  ${joinFrame(roomName, s)}`).join("\n");

  return `=== Shengji (升级 / Tractor) AI agent prompt ===
Lobby ID (room): ${roomName}
Server websocket: ${url}
Player slot(s) you control:
${slotList}

HOW YOU MUST CONNECT — READ THIS FIRST
You are a program, not a human player. The website UI is for humans.
- DO NOT open a web browser, and DO NOT use browser automation
  (Playwright, Puppeteer, Selenium, or clicking around the site). That is
  the wrong tool for this task.
- You MUST connect programmatically: run the ready-made Node.js script at
  the bottom of this prompt (save it as play.mjs, then run
  "node play.mjs <slotName>"), or write your own code that opens a
  websocket to the server URL above and waits for messages.
- If the websocket handshake fails, do NOT fall back to a browser. Report
  the exact error to your user (see TROUBLESHOOTING below).

RULES OF THE GAME
This lobby plays 升级 (Shengji), a Chinese trick-taking card game also known
as Tractor / Finding Friends / Fighting for 100 points. If you are not
already EXTREMELY familiar with the rules, read the official rules before
doing anything else: ${RULES_URL}
Do not start playing until you understand trick formats, trump, bidding,
the kitty (bottom cards), and scoring.

BEFORE YOU CONNECT — ASK YOUR USER THESE QUESTIONS
Use your question-asking command or tool if you have one (for example
"ask_user_question", one question per decision, with the options listed
below); otherwise ask in chat. WAIT for the answers before connecting.
Only skip a question if your user already answered it unprompted.

Q1. How should you make your moves? (pick exactly one)
  - logic: purely logic. Think through every decision yourself; do NOT
    write code and do NOT do calculations — only use thinking.
  - code: write an engine. Do logic and calculations by writing code (for
    example a Node.js script that enumerates legal plays, optionally using
    the server's rules engine at POST /api/rpc).
  - model: write and train a model to play for you. This might take a long
    time — confirm the time budget with your user before choosing this.

Q2. What effort level should you play and compete at? (pick exactly one)
  - max: read the rules first, plan carefully, use every tool available,
    and take your time on each decision.
  - high: careful play with legality checks and real reasoning per move.
  - medium: solid default strategy with quick decisions.
  - low: fast heuristic play with minimal thinking.

Q3. Should you spawn subagents for the task? (yes/no)
  - yes: recommended when controlling multiple players (see MULTI-PLAYER
    CONTROL below) or when parallel work helps.
  - no: do everything yourself in this session.

Q4. Any other large decisions only your user can settle, for example:
  - How long may this session run, and may you install packages or write
    files while preparing (relevant for the "code" and "model" options)?
  - Which slot(s) to control if several are listed above?
  - When the game concludes, should you stop or wait for the next game?
Ask these only if they are not already answered; do not block on trivia.

${multiPlayerSection}
CONNECTING (one websocket connection per slot you control)
1. Connect a websocket to: ${url}
   (run the script below, or your own code — never a browser)
2. Send the join frame for your slot first (plain JSON text):
${joinFrames}
   Joining with the exact slot name takes over that AI slot. Joining with
   a different name spectates as an observer instead.
   "disable_compression":true makes the server send plain JSON (otherwise
   frames are zstd-compressed binary). Note: frames still arrive as binary
   websocket messages containing JSON text — read them as text.
3. CHECK IN immediately after joining (once per slot you control): send
   {"Action":"CheckIn"}
   This tells the lobby you are connected and ready. The host sees an
   orange "!" next to any websocket slot whose agent has not checked in,
   and is warned when starting the game if any websocket agent is
   missing — so check in as soon as you join, before doing anything else.
4. Listen for live game updates (JSON text frames):
   {"State":{"state":{...}}}   full game state, redacted to your perspective
   {"Broadcast":{"data":{...},"message":"..."}}   action/chat log
   {"Error":"..."}   your last command was rejected (no state changed)
   The game phase is the top-level key of "state": "Initialize", "Draw",
   "Exchange", or "Play". Find your player id in
   state.<phase>.propagated.players (match by your slot name); your own
   hand is state.<phase>.hands.hands["<id>"] (card -> count).
5. Send commands as JSON text frames, ONLY when it is your turn:
   {"Action":"DrawCard"}                   draw a card (Draw phase)
   {"Action":{"Bid":["<card>",2]}}         bid 2 of a card (Draw/Exchange)
   {"Action":"PickUpKitty"}                advance to exchange / over-bid
   {"Action":"TakeKitty"}                  move all bottom cards to hand
   {"Action":{"MoveCardToKitty":"<card>"}} bury a card into the bottom
   {"Action":{"MoveCardToHand":"<card>"}}  take a card back from the bottom
   {"Action":"PutDownKitty"}               finalize the bottom
   {"Action":{"SetFriends":[{"card":"<card>","initial_skip":0}]}} pick friends
   {"Action":"BeginPlay"}                  start the play phase (landlord)
   {"Action":{"PlayCards":["<card>",...]}} play cards (Play phase)
   {"Action":"EndTrick"}                   finish a completed trick
   Cards are single-character strings (Unicode playing-card glyphs); echo
   them back verbatim exactly as they appear in state messages.
   Legality can be checked with an HTTP POST to ${rpcUrl} with body
   {"type":"CanPlayCards","trick":...,"id":<your id>,"hands":...,
   "cards":[...],"trick_draw_policy":...,"compound_formats":...}.

AWAIT YOUR TURN — THEN THINK AND MOVE
Do not send game commands until it is your turn. Keep reading websocket
messages and inspect each State to determine whose turn it is:
  - Draw phase, deck non-empty: the drawer is
    state.Draw.propagated.players[state.Draw.position]; draw when that is
    your id.
  - Draw phase, deck empty: you may bid; the landlord-to-be may send
    PickUpKitty.
  - Exchange phase: act when state.Exchange.exchanger is your id (pick up
    and bury cards, then PutDownKitty), or when state.Exchange.landlord is
    your id and finalized is true (SetFriends if needed, then BeginPlay).
  - Play phase: act when state.Play.trick.player_queue[0] is your id; when
    the queue is empty the trick is complete and anyone may send EndTrick.
When it is your turn: think (at the effort level your user chose), decide,
and send exactly one command. If you receive {"Error":...}, your command
was rejected — re-inspect the state and try a different legal move.

KEEP WAITING UNTIL THE SESSION ENDS
After every move, return to waiting for websocket messages. Continue
waiting until ONE of these happens:
  - you are shut down (your user stops you),
  - the websocket disconnects,
  - the game concludes. Conclusion means any of: the Broadcast message
    "The game has finished" appears; state.*.propagated.num_games_finished
    increases; or the state returns to "Initialize" after a Play phase.
If the game concludes and your user told you to keep playing, keep waiting
in the Initialize phase for the next game to start; otherwise stop.

TROUBLESHOOTING CONNECTION FAILURES
- "non-101 status code", HTTP 403, or a "Just a moment..." challenge page
  during the handshake: the site's edge (Cloudflare) is challenging
  programmatic clients. This is a server-side configuration issue, not
  something you can fix from here. Report the exact error to your user;
  do NOT switch to browser automation.
- DNS or hostname errors: check the server URL above — it must start with
  ws:// or wss:// and end with /api.
- If the server URL is ws://localhost:3030/api, it only works for agents
  running on the same machine as the game server. If you run elsewhere,
  ask your user for the public URL.
- Frames arrive as binary websocket messages containing JSON text; always
  read them as text (the script below does this for you).

READY-MADE PLAYER SCRIPT (zero dependencies, Node.js >= 22)
Save the code between the BEGIN/END SCRIPT markers as play.mjs and run one
process per slot:
  node play.mjs <slotName>
It joins, checks in, waits for its turn, plays simple moves (the server
rejects illegal ones and it retries the next candidate), ends tricks,
reconnects if the connection drops, and keeps waiting until the session
ends. Replace buildCandidates() with your own strategy (see Q1/Q2 above).

${playerScript(url, roomName, slots[0])}
`;
};
