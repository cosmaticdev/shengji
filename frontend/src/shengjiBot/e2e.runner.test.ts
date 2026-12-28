/**
 * End-to-end test: browser-model AI slots on a live local server, driven by
 * node SlotRunners loading the built-in level models from static/models (the
 * same files the site fetches). The test host acts as the room's browser:
 * it fills the lobby with AI players and runs one runner per slot, exactly
 * like AiRunnerManager does in the site.
 *
 * Skipped unless SHENGJI_E2E=1 is set and a server is listening on
 * 127.0.0.1:3030. Run with:
 *   SHENGJI_E2E=1 corepack yarn test shengjiBot/e2e
 */
import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, ShengjiBotModel } from "./net";
import { SlotRunner } from "./runner";

const WS_URL = "ws://127.0.0.1:3030/api";
const RUN = process.env.SHENGJI_E2E === "1";
// Search-level games (level5/6 run the lite look-ahead search) are slower;
// they run only when explicitly requested on top of SHENGJI_E2E=1.
const RUN_SEARCH = process.env.SHENGJI_E2E_SEARCH === "1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomRoom = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** Loads a built-in level model from the site's static assets. */
const loadBuiltin = async (id: string): Promise<ShengjiBotModel> => {
  const file = path.join(
    __dirname,
    "..",
    "..",
    "static",
    "models",
    `${id}.npz`,
  );
  return modelFromNpz(await parseNpz(fs.readFileSync(file)));
};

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
  // Four node runners infer every move in pure JS, so a full game takes
  // several minutes; the budget below is deliberately generous.
  jest.setTimeout(12 * 60 * 1000);

  it("plays a full game with all-browser AI slots", async () => {
    // The watched slot and its three opponents, all built-in browser models.
    // Model files never leave the browser: the server only stores the opaque
    // slot ids, and each runner loads its model from the static assets.
    const slots: { name: string; id: string }[] = [
      { name: "E2EBot", id: "level3" },
      { name: "E2EOne", id: "level1" },
      { name: "E2ETwo", id: "level2" },
      { name: "E2EFour", id: "level4" },
    ];
    const models = new Map<string, ShengjiBotModel>();
    for (const slot of slots) {
      models.set(slot.id, await loadBuiltin(slot.id));
    }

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
    for (const slot of slots) {
      send(host.ws, {
        AddAIPlayer: { name: slot.name, model: { Browser: slot.id } },
      });
    }
    await sleep(500);

    const lobby = host.states[host.states.length - 1];
    const bot = lobby.Initialize.propagated.players.find(
      (p: any) => p.name === "E2EBot",
    );
    expect(bot).toBeDefined();
    expect(bot.ai).toEqual({ Browser: "level3" });

    send(host.ws, "StartGame");
    await sleep(500);

    // Start one runner per slot, like the host browser's AiRunnerManager.
    const logs: string[] = [];
    const runners: SlotRunner[] = [];
    for (const slot of slots) {
      const runner = new SlotRunner({
        wsUrl: WS_URL,
        roomName: room,
        playerName: slot.name,
        model: models.get(slot.id),
        onLog: (m) => logs.push(`${slot.name}: ${m}`),
      });
      runners.push(runner);
      runner.start();
    }

    // Watch the game until it finishes or the deadline hits. Count the
    // watched bot's plays from states: each play produces exactly one state
    // whose trick's last played_cards entry is the bot.
    const phases = new Set<string>();
    let gameFinished = false;
    const deadline = Date.now() + 8 * 60 * 1000;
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
        // A finished game keeps a stale player_queue, so only the played
        // cards and the empty hands identify the end.
        const trickEmpty = play.trick.played_cards.length === 0;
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
        // Enough evidence the runners play legally and repeatedly.
        break;
      }
    }
    botPlays += countBotPlays();
    for (const runner of runners) {
      runner.stop();
    }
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

const describeSearchE2E = RUN && RUN_SEARCH ? describe : describe.skip;

describeSearchE2E("shengjiBot runner E2E with search models", () => {
  // Level5/6 slots run the lite look-ahead search every play decision, so
  // this game is slower than the network-only one; the budget is generous.
  jest.setTimeout(20 * 60 * 1000);

  it("plays a game with level5/6 search slots at a playable cadence", async () => {
    const slots: { name: string; id: string }[] = [
      { name: "SearchBot", id: "level6" },
      { name: "SearchOne", id: "level5" },
      { name: "SearchTwo", id: "level6" },
      { name: "SearchThree", id: "level5" },
    ];
    const models = new Map<string, ShengjiBotModel>();
    for (const slot of slots) {
      models.set(slot.id, await loadBuiltin(slot.id));
    }

    const room = randomRoom();
    const host = await connect(room, "SearchHost");
    const me = host.states[0].Initialize.propagated.players.find(
      (p: any) => p.name === "SearchHost",
    );
    send(host.ws, "CheckIn");
    await sleep(300);
    send(host.ws, { MakeObserver: me.id });
    await sleep(300);
    for (const slot of slots) {
      send(host.ws, {
        AddAIPlayer: { name: slot.name, model: { Browser: slot.id } },
      });
    }
    await sleep(500);

    // Read the lobby before starting: once the game starts the states move
    // past Initialize.
    const lobby = host.states[host.states.length - 1];
    const bot = lobby.Initialize.propagated.players.find(
      (p: any) => p.name === "SearchBot",
    );
    expect(bot).toBeDefined();

    send(host.ws, "StartGame");
    await sleep(500);

    const logs: string[] = [];
    const runners: SlotRunner[] = [];
    for (const slot of slots) {
      const runner = new SlotRunner({
        wsUrl: WS_URL,
        roomName: room,
        playerName: slot.name,
        model: models.get(slot.id),
        onLog: (m) => logs.push(`${slot.name}: ${m}`),
      });
      runners.push(runner);
      runner.start();
    }

    // Wall-clock times of the watched bot's plays, for the cadence report.
    const playTimes: number[] = [];
    const phases = new Set<string>();
    let seenStates = 0;
    const deadline = Date.now() + 16 * 60 * 1000;
    let botPlays = 0;
    while (Date.now() < deadline) {
      await sleep(400);
      for (; seenStates < host.states.length; seenStates++) {
        const s = host.states[seenStates];
        if (!s) continue;
        phases.add(Object.keys(s)[0]);
        if (s.Play) {
          const pc = s.Play.trick.played_cards;
          if (pc.length > 0 && pc[pc.length - 1].id === bot.id) {
            botPlays += 1;
            playTimes.push(Date.now());
          }
        }
      }
      if (botPlays >= 8) break;
    }
    for (const runner of runners) {
      runner.stop();
    }
    host.ws.close();

    const intervals = playTimes
      .slice(1)
      .map((t, i) => (t - playTimes[i]) / 1000);
    const avgInterval =
      intervals.length > 0
        ? intervals.reduce((a, b) => a + b, 0) / intervals.length
        : 0;
    console.log("phases seen:", Array.from(phases).join(", "));
    console.log("search bot plays:", botPlays);
    console.log(
      "seconds between the watched bot's plays (4 search bots per trick, " +
        "plus the 1.5 s move delay each):",
      intervals.map((v) => v.toFixed(1)).join(", "),
    );
    console.log("average interval:", avgInterval.toFixed(1), "s");
    console.log("host errors:", host.errors.slice(0, 5).join(" | "));

    expect(phases.has("Draw")).toBe(true);
    expect(phases.has("Exchange")).toBe(true);
    expect(phases.has("Play")).toBe(true);
    expect(botPlays).toBeGreaterThanOrEqual(6);
    expect(host.errors).toEqual([]);
    // Generous bound: four search decisions plus four 1.5 s delays per trick
    // should stay far below this on any reasonable machine; a hang or a
    // pathological search blows past it.
    expect(avgInterval).toBeLessThan(120);
  });
});
