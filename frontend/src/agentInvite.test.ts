import { buildAgentInviteBlob, RULES_URL } from "./agentInvite";

const ROOM = "0123456789abcdef";
const URL = "ws://example.test:3030/api";

describe("buildAgentInviteBlob", () => {
  const single = buildAgentInviteBlob(ROOM, ["External AI 1"], URL);
  const multi = buildAgentInviteBlob(
    ROOM,
    ["External AI 1", "External AI 2"],
    URL,
  );

  it("includes lobby identity and connection details", () => {
    expect(single).toContain(`Lobby ID (room): ${ROOM}`);
    expect(single).toContain(`Server websocket: ${URL}`);
    expect(single).toContain("External AI 1");
    expect(single).toContain(
      `{"room_name":"${ROOM}","name":"External AI 1","disable_compression":true}`,
    );
  });

  it("links the rules and instructs reading them", () => {
    expect(single).toContain(RULES_URL);
    expect(single).toContain("EXTREMELY familiar with the rules");
    expect(single).toContain("read the official rules before");
  });

  it("asks the user pre-flight questions via a question command if available", () => {
    expect(single).toContain(
      "BEFORE YOU CONNECT — ASK YOUR USER THESE QUESTIONS",
    );
    expect(single).toContain("ask_user_question");
    expect(single).toContain("WAIT for the answers before connecting");
  });

  it("asks about move strategy: logic, code, or model", () => {
    expect(single).toContain("Q1. How should you make your moves?");
    expect(single).toContain("- logic: purely logic");
    expect(single).toContain("do NOT");
    expect(single).toContain("only use thinking");
    expect(single).toContain("- code: write an engine");
    expect(single).toContain("- model: write and train a model");
    expect(single).toContain("might take a long");
  });

  it("asks about effort level: max, high, medium, low", () => {
    expect(single).toContain("Q2. What effort level");
    expect(single).toContain("- max:");
    expect(single).toContain("- high:");
    expect(single).toContain("- medium:");
    expect(single).toContain("- low:");
  });

  it("asks whether to spawn subagents", () => {
    expect(single).toContain("Q3. Should you spawn subagents");
  });

  it("asks about other large open decisions", () => {
    expect(single).toContain("Q4. Any other large decisions");
  });

  it("instructs awaiting websocket turns and waiting until session end", () => {
    expect(single).toContain("AWAIT YOUR TURN");
    expect(single).toContain("Do not send game commands until it is your turn");
    expect(single).toContain("KEEP WAITING UNTIL THE SESSION ENDS");
    expect(single).toContain("you are shut down");
    expect(single).toContain("the websocket disconnects");
    expect(single).toContain("the game concludes");
    expect(single).toContain("The game has finished");
  });

  it("documents turn detection per phase and the command list", () => {
    expect(single).toContain(
      "state.Draw.propagated.players[state.Draw.position]",
    );
    expect(single).toContain("state.Exchange.exchanger");
    expect(single).toContain("state.Play.trick.player_queue[0]");
    expect(single).toContain('{"Action":"DrawCard"}');
    expect(single).toContain('{"Action":{"PlayCards":["<card>",...]}}');
    expect(single).toContain('{"Action":"EndTrick"}');
    expect(single).toContain('{"Action":"TakeKitty"}');
    // RPC endpoint must be HTTP(S), not a websocket URL.
    expect(single).toContain("http://example.test:3030/api/rpc");
    expect(single).not.toContain("POST ws://");
  });

  it("includes anti-cheat subagent instructions only for multiple slots", () => {
    expect(multi).toContain("MULTI-PLAYER CONTROL (you control 2 players");
    expect(multi).toContain("ONE INDIVIDUAL SUBAGENT PER PLAYER");
    expect(multi).toContain("ANTI-CHEAT RULES");
    expect(multi).toContain("must not share information");
    expect(multi).toContain("External AI 2");
    expect(multi).toContain(
      `{"room_name":"${ROOM}","name":"External AI 2","disable_compression":true}`,
    );
    // Single-slot blob keeps a short pointer to the multi-player rules.
    expect(single).toContain("You control a single slot");
    expect(single).not.toContain("ANTI-CHEAT RULES (critical)");
  });

  it("instructs agents to check in after joining", () => {
    expect(single).toContain("CHECK IN immediately after joining");
    expect(single).toContain('{"Action":"CheckIn"}');
    expect(single).toContain('orange "!"');
    expect(multi).toContain("send its own");
    expect(multi).toContain('{"Action":"CheckIn"} check-in');
  });

  it("mandates programmatic connection and forbids browser automation", () => {
    expect(single).toContain("HOW YOU MUST CONNECT");
    expect(single).toContain("DO NOT open a web browser");
    expect(single).toContain("DO NOT use browser automation");
    expect(single).toContain("do NOT fall back to a browser");
    expect(single).toContain("You MUST connect programmatically");
  });

  it("includes a complete ready-made player script", () => {
    expect(single).toContain("READY-MADE PLAYER SCRIPT");
    expect(single).toContain("// ==== BEGIN SCRIPT ====");
    expect(single).toContain("// ==== END SCRIPT ====");
    expect(single).toContain("node play.mjs <slotName>");
    expect(single).toContain("function buildCandidates(P)");
    expect(single).toContain("function onState(state)");
    expect(single).toContain('send({ Action: "CheckIn" })');
    expect(single).toContain("MOVE_DELAY_MS = 1500");
    // The script must not contain template-literal syntax that would break
    // the surrounding TypeScript template literal.
    const script = single.split("// ==== BEGIN SCRIPT ====")[1];
    expect(script).not.toContain("${");
    expect(script).not.toContain("`");
  });

  it("documents connection troubleshooting without browser fallback", () => {
    expect(single).toContain("TROUBLESHOOTING CONNECTION FAILURES");
    expect(single).toContain("non-101 status code");
    expect(single).toContain("Just a moment...");
    expect(single).toContain("ws://localhost:3030/api");
    expect(single).toContain("do NOT switch to browser automation");
  });

  it("produces a stable, non-empty prompt", () => {
    expect(single.length).toBeGreaterThan(2000);
    expect(buildAgentInviteBlob(ROOM, ["External AI 1"], URL)).toBe(single);
  });

  // Prints the blob once so its formatting can be inspected in test output.
  it("prints the multi-slot blob for inspection", () => {
    console.log(multi);
  });
});
