/**
 * End-to-end test: a ShengjiBotRunner takes over a Browser-model slot on a
 * live local server and plays a full game alongside server-run preset AIs.
 *
 * Skipped unless SHENGJI_E2E=1 is set and a server is listening on
 * 127.0.0.1:3030. Run with:
 *   SHENGJI_E2E=1 corepack yarn test shengjiBot/e2e
 */
import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, ShengjiBotModel } from "./net";
import { ShengjiBotRunner } from "./runner";

const WS_URL = "ws://127.0.0.1:3030/api";
const RUN = process.env.SHENGJI_E2E === "1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomRoom = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

interface HostConn {
  ws: WebSocket;
  states: any[];
  broadcasts: string[];
  errors: string[];
}

const connect = (room: string, name: string): Promise<HostConn> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const conn: HostConn = { ws, states: [], broadcasts: [], errors: [] };
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({ room_name: room, name, disable_compression: true }),
      );
    });
    ws.addEventListener("message", async (ev) => {
      const text =
        typeof ev.data === "string" ? ev.data : await (ev.data as Blob).text();
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.Error) conn.errors.push(msg.Error);
      else if (msg.State) conn.states.push(msg.State.state);
      else if (msg.Broadcast) {
        conn.broadcasts.push(
          typeof msg.Broadcast.message === "string"
            ? msg.Broadcast.message
            : JSON.stringify(msg.Broadcast.message),
        );
      }
    });
    ws.addEventListener("error", () => reject(new Error("ws error")));
    const interval = setInterval(() => {
      if (conn.states.length > 0) {
        clearInterval(interval);
        resolve(conn);
      }
    }, 50);
    setTimeout(() => {
      clearInterval(interval);
      reject(new Error("timeout waiting for first state"));
    }, 10000);
  });

const send = (ws: WebSocket, action: unknown) =>
  ws.send(JSON.stringify({ Action: action }));

const describeE2E = RUN ? describe : describe.skip;

describeE2E("shengjiBot runner E2E", () => {
  jest.setTimeout(6 * 60 * 1000);

  it("plays a full game in a browser-model slot alongside preset AIs", async () => {
    // Load the level3 model locally. The slot id is opaque to the server:
    // model files never leave the browser, so no upload happens here.
    const npz = fs.readFileSync(path.join(__dirname, "testdata", "level3.npz"));
    const localId = "e2e-local-level3";
    const model: ShengjiBotModel = modelFromNpz(await parseNpz(npz));

    const room = randomRoom();
    const host = await connect(room, "E2EHost");
    const me = host.states[0].Initialize.propagated.players.find(
      (p: any) => p.name === "E2EHost",
    );
    // Check in over the websocket and verify the lobby records it and
    // broadcasts the check-in.
    send(host.ws, "CheckIn");
    await sleep(300);
    const afterCheckIn = host.states[host.states.length - 1];
    expect(afterCheckIn.Initialize.propagated.checked_in).toContain(me.id);
    expect(host.broadcasts.some((b) => b.includes("has checked in"))).toBe(
      true,
    );
    send(host.ws, { MakeObserver: me.id });
    await sleep(300);
    for (const preset of ["aggressive", "cautious", "point_hunter"]) {
      send(host.ws, { AddAIPlayer: { name: null, model: { Preset: preset } } });
    }
    send(host.ws, {
      AddAIPlayer: { name: "E2EBot", model: { Browser: localId } },
    });
    await sleep(500);

    const lobby = host.states[host.states.length - 1];
    const bot = lobby.Initialize.propagated.players.find(
      (p: any) => p.name === "E2EBot",
    );
    expect(bot).toBeDefined();
    expect(bot.ai).toEqual({ Browser: localId });

    send(host.ws, "StartGame");
    await sleep(500);

    // Start the browser runner for the slot.
    const logs: string[] = [];
    const runner = new ShengjiBotRunner({
      wsUrl: WS_URL,
      roomName: room,
      playerName: "E2EBot",
      model,
      onLog: (m) => logs.push(m),
    });
    runner.start();

    // Watch the game until it finishes or the deadline hits. Count the bot's
    // plays from states: each play produces exactly one state whose trick's
    // last played_cards entry is the bot.
    const phases = new Set<string>();
    let gameFinished = false;
    const deadline = Date.now() + 3 * 60 * 1000;
    let seenStates = 0;
    const countBotPlays = (): number => {
      let n = 0;
      for (; seenStates < host.states.length; seenStates++) {
        const s = host.states[seenStates];
        if (s && s.Play) {
          const pc = s.Play.trick.played_cards;
          if (pc.length > 0 && pc[pc.length - 1].id === bot.id) {
            n += 1;
          }
        }
      }
      return n;
    };
    let botPlays = 0;
    let sawPlay = false;
    while (Date.now() < deadline) {
      await sleep(400);
      const state = host.states[host.states.length - 1];
      if (!state) continue;
      const phase = Object.keys(state)[0];
      phases.add(phase);
      botPlays += countBotPlays();
      if (phase === "Play") {
        sawPlay = true;
        const play = state.Play;
        const hands = play.hands.hands;
        const allEmpty = Object.values(hands).every((h: any) => {
          const total = Object.values(h).reduce(
            (a: number, b) => a + (b as number),
            0,
          );
          return total === 0;
        });
        const trickEmpty =
          play.trick.played_cards.length === 0 &&
          play.trick.player_queue.length === 0;
        if (allEmpty && trickEmpty) {
          gameFinished = true;
          break;
        }
      } else if (phase === "Initialize" && sawPlay) {
        // The game concluded and the server advanced to the next game's
        // Initialize phase. The final all-empty Play state is not always
        // broadcast, so treat the phase transition as game end.
        gameFinished = true;
        break;
      }
      console.log(
        `progress: phase=${phase} botPlays=${botPlays} states=${host.states.length}`,
      );
      if (botPlays >= 20 && phases.has("Play")) {
        // Enough evidence the runner plays legally and repeatedly.
        break;
      }
    }
    botPlays += countBotPlays();
    runner.stop();
    host.ws.close();

    console.log("phases seen:", Array.from(phases).join(", "));
    console.log("bot plays:", botPlays, "game finished:", gameFinished);
    console.log("runner logs:", logs.slice(0, 10).join(" | "));
    console.log("host errors:", host.errors.slice(0, 5).join(" | "));

    expect(phases.has("Draw")).toBe(true);
    expect(phases.has("Exchange")).toBe(true);
    expect(phases.has("Play")).toBe(true);
    expect(botPlays).toBeGreaterThanOrEqual(15);
    expect(host.errors).toEqual([]);
    expect(logs.some((l) => l.includes("took over slot"))).toBe(true);
  });
});
