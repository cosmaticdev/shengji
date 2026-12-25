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

Minimal zero-dependency Node.js (>= 22) example — run ONE process per slot,
passing the slot name as the first argument:

const slotName = process.argv[2] ?? ${JSON.stringify(slots[0])};
const ws = new WebSocket(${JSON.stringify(url)});
ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ room_name: ${JSON.stringify(roomName)}, name: slotName, disable_compression: true }));
  ws.send(JSON.stringify({ Action: "CheckIn" }));
});
ws.addEventListener("message", async (ev) => {
  const text = typeof ev.data === "string" ? ev.data : await ev.data.text();
  const msg = JSON.parse(text);
  if (msg.Error) { console.error(msg.Error); return; }
  if (!msg.State) return;
  const state = msg.State.state;
  // Inspect state, wait until it is your turn, then respond, e.g.:
  // ws.send(JSON.stringify({ Action: "DrawCard" }));
});
`;
};
