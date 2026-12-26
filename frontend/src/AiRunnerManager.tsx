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
}

/**
 * Drives the browser-model AI slots of the current room from this tab: the
 * built-in Shengji-Bot levels, uploaded .npz networks, and uploaded weights.
 * Uploaded model files are stored only in this browser's IndexedDB, never on
 * the server; every decision happens here.
 *
 * Renders nothing — there is no status UI. To avoid two humans in one room
 * both driving the same slot, runners only start when the local user is an
 * observer or the first human player in turn order; keep this tab open while
 * playing.
 */
const AiRunnerManager = (): JSX.Element | null => {
  const { state } = React.useContext(AppStateContext);
  const runnersRef = React.useRef<Map<number, RunningSlot>>(new Map());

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
  const shouldDrive = amObserver || amFirstHuman;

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
      };
      runners.set(playerId, placeholder);
      loadSlotPolicy(info.ref)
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
          });
          existing.runner = runner;
          runner.start();
        })
        .catch((e) => {
          // Keep the placeholder so a broken slot is not retried on every
          // state; the console carries the diagnosis now that there is no UI.
          console.error(`AI runner for ${info.name} failed to start`, e);
        });
    }
  }, [state.gameState, shouldDrive, state.roomName]);

  React.useEffect(() => {
    const runners = runnersRef.current;
    return () => {
      for (const slot of Array.from(runners.values())) {
        slot.runner?.stop();
      }
      runners.clear();
    };
  }, []);

  return null;
};

export default AiRunnerManager;
