import * as React from "react";

import { AppStateContext } from "./AppStateProvider";
import { ModelSource, Player } from "./gen-types";
import { parseNpz } from "./shengjiBot/npz";
import { modelFromNpz } from "./shengjiBot/net";
import { SlotRunner, SlotPolicy, shengjiBotPolicy } from "./shengjiBot/runner";
import { aiWeightsPolicy } from "./shengjiBot/aiWeights";
import { getModel } from "./modelStore";
import { builtinModelById, loadBuiltinModel } from "./shengjiBot/builtinModels";
import { AiWeights } from "./gen-types";

import type { JSX } from "react";

interface PropagatedLike {
  players: Player[];
}

function propagatedOf(gameState: unknown): PropagatedLike | null {
  if (gameState === null || typeof gameState !== "object") {
    return null;
  }
  const gs = gameState as Record<string, { propagated?: PropagatedLike }>;
  for (const key of ["Initialize", "Draw", "Exchange", "Play"]) {
    if (key in gs && gs[key] && gs[key].propagated) {
      return gs[key].propagated;
    }
  }
  return null;
}

interface SlotModelRef {
  kind: "browser" | "uploaded";
  id: string;
}

function slotModelRef(ai: ModelSource | null | undefined): SlotModelRef | null {
  if (ai && typeof ai === "object") {
    if ("Browser" in ai) {
      return { kind: "browser", id: ai.Browser };
    }
    if ("Uploaded" in ai) {
      return { kind: "uploaded", id: ai.Uploaded };
    }
  }
  return null;
}

function loadSlotPolicy(ref: SlotModelRef): Promise<SlotPolicy> {
  if (ref.kind === "browser" && builtinModelById(ref.id) !== undefined) {
    // Built-in models ship as static assets; everything else lives in
    // this browser's IndexedDB.
    return loadBuiltinModel(ref.id).then((model) => shengjiBotPolicy(model));
  }
  return getModel(ref.id).then((record) => {
    if (record === null) {
      throw new Error(
        "model not found in this browser (models are stored per-browser in IndexedDB)",
      );
    }
    if (ref.kind === "browser") {
      return parseNpz(new Uint8Array(record.bytes)).then((parsed) =>
        shengjiBotPolicy(modelFromNpz(parsed)),
      );
    }
    const parsed = JSON.parse(new TextDecoder().decode(record.bytes));
    const weights: AiWeights =
      parsed !== null && typeof parsed === "object" && "weights" in parsed
        ? (parsed as { weights: AiWeights }).weights
        : (parsed as AiWeights);
    return aiWeightsPolicy(weights);
  });
}

function websocketUrl(): string {
  const runtimeHost = (window as unknown as { _WEBSOCKET_HOST?: string })
    ._WEBSOCKET_HOST;
  if (runtimeHost !== undefined && runtimeHost !== null) {
    return runtimeHost;
  }
  return (
    (location.protocol === "https:" ? "wss://" : "ws://") +
    location.host +
    location.pathname +
    (location.pathname.endsWith("/") ? "api" : "/api")
  );
}

interface RunningSlot {
  playerId: number;
  name: string;
  runner: SlotRunner | null;
  status: string;
  lastLog: string;
}

/**
 * Runs browser-model AI slots (the built-in Shengji-Bot levels, uploaded
 * .npz networks, and uploaded weights) in this tab. Uploaded model files are
 * stored only in this browser's IndexedDB, never on the server; every
 * decision happens here.
 *
 * To avoid two humans in one room both driving the same slot, runners only
 * start when the local user is an observer or the first human player in turn
 * order. The panel shows what is running and allows stopping it.
 */
const AiRunnerManager = (): JSX.Element | null => {
  const { state } = React.useContext(AppStateContext);
  const [slots, setSlots] = React.useState<RunningSlot[]>([]);
  const [enabled, setEnabled] = React.useState<boolean>(true);
  const runnersRef = React.useRef<Map<number, RunningSlot>>(new Map());
  const [tick, setTick] = React.useState<number>(0);

  const propagated = propagatedOf(state.gameState);
  const players = propagated?.players ?? [];
  const myName = state.name;

  // Discover browser-run model slots in the current game state.
  const browserSlots = players.filter((p) => slotModelRef(p.ai) !== null);

  // Are we the designated driver? Observers always; otherwise the first
  // human (non-AI) player in turn order.
  const firstHuman = players.find((p) => p.ai === null || p.ai === undefined);
  const amObserver = !players.some((p) => p.name === myName);
  const amFirstHuman = firstHuman !== undefined && firstHuman.name === myName;
  const shouldDrive = enabled && (amObserver || amFirstHuman);

  React.useEffect(() => {
    const runners = runnersRef.current;
    const wanted = new Map<
      number,
      { id: number; name: string; ref: SlotModelRef }
    >();
    if (shouldDrive) {
      for (const p of browserSlots) {
        const ref = slotModelRef(p.ai);
        if (ref !== null) {
          wanted.set(p.id, { id: p.id, name: p.name, ref });
        }
      }
    }
    // Stop runners whose slots vanished or that are no longer wanted.
    for (const [playerId, slot] of Array.from(runners.entries())) {
      if (!wanted.has(playerId)) {
        slot.runner?.stop();
        runners.delete(playerId);
      }
    }
    // Start runners for new slots.
    for (const [playerId, info] of Array.from(wanted.entries())) {
      if (runners.has(playerId)) {
        continue;
      }
      const placeholder: RunningSlot = {
        playerId,
        name: info.name,
        runner: null,
        status: "loading model",
        lastLog: "",
      };
      runners.set(playerId, placeholder);
      setTick((t) => t + 1);
      const loadPolicy: Promise<SlotPolicy> = loadSlotPolicy(info.ref);
      loadPolicy
        .then((policy) => {
          const existing = runners.get(playerId);
          if (existing === undefined) {
            return; // slot disappeared while loading
          }
          const runner = new SlotRunner({
            wsUrl: websocketUrl(),
            roomName: state.roomName,
            playerName: info.name,
            policy,
            onLog: (m) => {
              const cur = runners.get(playerId);
              if (cur) {
                cur.lastLog = m;
                setTick((t) => t + 1);
              }
            },
            onStatus: (s) => {
              const cur = runners.get(playerId);
              if (cur) {
                cur.status = s;
                setTick((t) => t + 1);
              }
            },
          });
          existing.runner = runner;
          existing.status = "starting";
          runner.start();
          setTick((t) => t + 1);
        })
        .catch((e) => {
          const cur = runners.get(playerId);
          if (cur) {
            cur.status = `error: ${(e as Error).message}`;
            setTick((t) => t + 1);
          }
        });
    }
    setSlots(Array.from(runners.values()));
  }, [state.gameState, shouldDrive, state.roomName, tick]);

  React.useEffect(() => {
    const runners = runnersRef.current;
    return () => {
      for (const slot of Array.from(runners.values())) {
        slot.runner?.stop();
      }
      runners.clear();
    };
  }, []);

  if (browserSlots.length === 0 && slots.length === 0) {
    return null;
  }

  return (
    <div
      style={{
        position: "fixed",
        bottom: "8px",
        right: "8px",
        zIndex: 1000,
        background: "rgba(0, 0, 0, 0.75)",
        color: "#eee",
        padding: "8px 12px",
        borderRadius: "6px",
        fontSize: "12px",
        maxWidth: "360px",
      }}
    >
      <div>
        <b>Browser AI runner</b>{" "}
        <button
          className="normal"
          style={{ fontSize: "11px", padding: "1px 6px" }}
          onClick={() => setEnabled((e) => !e)}
        >
          {enabled ? "Disable in this tab" : "Enable in this tab"}
        </button>
      </div>
      {!shouldDrive && enabled && (
        <div style={{ color: "#fbbf24" }}>
          Another player is driving the browser AI slots; this tab is idle.
        </div>
      )}
      {slots.length === 0 && shouldDrive && (
        <div>Loading browser AI models...</div>
      )}
      {slots.map((s) => (
        <div key={s.playerId}>
          {s.name}: {s.status}
          {s.lastLog !== "" && (
            <div style={{ color: "#9ca3af", fontSize: "11px" }}>
              {s.lastLog}
            </div>
          )}
        </div>
      ))}
      <div style={{ color: "#9ca3af", fontSize: "11px", marginTop: "4px" }}>
        Built-in and custom models run locally in this tab, never on the server;
        keep it open while playing. If several people are in the room, only one
        tab should drive the slots.
      </div>
    </div>
  );
};

export default AiRunnerManager;
