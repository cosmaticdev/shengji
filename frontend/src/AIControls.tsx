import * as React from "react";

import { AppStateContext } from "./AppStateProvider";
import { WebsocketContext } from "./WebsocketProvider";
import { AiWeights, ModelSource, Player } from "./gen-types";

import type { JSX } from "react";

interface PresetModelInfo {
  id: string;
  name: string;
  description: string;
  weights: AiWeights;
}

interface UploadedModelInfo {
  id: string;
  name: string;
}

interface AiModelsResponse {
  presets: PresetModelInfo[];
  uploaded: UploadedModelInfo[];
}

interface IProps {
  players: Player[];
}

type ModelSelection = string; // "preset:<id>" | "uploaded:<id>" | "external"

const selectionToModelSource = (selection: ModelSelection): ModelSource => {
  if (selection === "external") {
    return "External";
  }
  const [kind, id] = selection.split(":", 2);
  if (kind === "uploaded") {
    return { Uploaded: id };
  }
  return { Preset: id };
};

const modelSourceLabel = (model: ModelSource): string => {
  if (model === "External") {
    return "external agent";
  }
  if ("Preset" in model) {
    return `preset ${model.Preset}`;
  }
  return `uploaded ${model.Uploaded}`;
};

const websocketUrl = (): string => {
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

/**
 * Builds the invite blob that an external agent can use to patch into the
 * lobby and play the reserved slot live over the game websocket.
 */
export const buildAgentInviteBlob = (
  roomName: string,
  slotName: string,
): string => {
  const url = websocketUrl();
  return `=== Shengji AI agent invite ===
Lobby ID (room): ${roomName}
Server websocket: ${url}
Slot player name: ${slotName}

Patch in and play live:
1. Connect a websocket to the server URL above.
2. Send this join frame first (plain JSON text):
   {"room_name":"${roomName}","name":"${slotName}","disable_compression":true}
   Joining with the exact slot name takes over that AI slot. Join with a
   different name to spectate as an observer instead.
   "disable_compression":true makes the server send plain JSON text frames
   (otherwise frames are zstd-compressed binary).
3. Listen for live game updates (JSON text frames):
   {"State":{"state":{...}}}  full game state, redacted to your perspective
   {"Broadcast":{"data":{...},"message":"..."}}  action/chat log
   {"Error":"..."}  your last command was rejected
   Game state phases: "Initialize", "Draw", "Exchange", "Play" (top-level key
   of "state"). Your player id is in state.*.propagated.players (match by
   name); your own hand is in state.*.hands.hands["<id>"] (card -> count).
4. Respond with commands (JSON text frames), when it is your turn:
   {"Action":"DrawCard"}                 draw a card (Draw phase)
   {"Action":{"Bid":["<card>",2]}}       bid 2 of a card (Draw/Exchange phase)
   {"Action":"PickUpKitty"}              take the bottom, become exchanger
   {"Action":"TakeKitty"}                move all bottom cards into your hand
   {"Action":{"MoveCardToKitty":"<card>"}}  bury a card
   {"Action":{"MoveCardToHand":"<card>"}}   take a card back from the bottom
   {"Action":"PutDownKitty"}             finalize the bottom
   {"Action":{"SetFriends":[{"card":"<card>","initial_skip":0}]}}  pick friends
   {"Action":"BeginPlay"}                start the play phase (landlord)
   {"Action":{"PlayCards":["<card>",...]}}  play cards (Play phase)
   {"Action":"EndTrick"}                 finish a completed trick
   Cards are single-character strings (Unicode playing-card glyphs); echo them
   back verbatim exactly as they appear in state messages.

Minimal zero-dependency Node.js (>= 22) example:

const ws = new WebSocket("${url}");
ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ room_name: "${roomName}", name: "${slotName}", disable_compression: true }));
});
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.Error) { console.error(msg.Error); return; }
  if (!msg.State) return;
  const state = msg.State.state;
  // Inspect state, decide your move, then respond, e.g.:
  // ws.send(JSON.stringify({ Action: "DrawCard" }));
});
`;
};

const AIControls = (props: IProps): JSX.Element => {
  const { send } = React.useContext(WebsocketContext);
  const { state: appState } = React.useContext(AppStateContext);
  const [models, setModels] = React.useState<AiModelsResponse>({
    presets: [],
    uploaded: [],
  });
  const [selection, setSelection] = React.useState<ModelSelection>("");
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState<boolean>(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  const refreshModels = React.useCallback(() => {
    fetch("/api/ai_models")
      .then((r) => r.json())
      .then((data: AiModelsResponse) => {
        setModels(data);
        setSelection((prev) => {
          if (prev !== "") {
            return prev;
          }
          return data.presets.length > 0
            ? `preset:${data.presets[0].id}`
            : "external";
        });
      })
      .catch((e) => console.error("failed to fetch AI models", e));
  }, []);

  React.useEffect(() => {
    refreshModels();
  }, [refreshModels]);

  const addAIPlayer = (model: ModelSource, name: string | null): void => {
    send({ Action: { AddAIPlayer: { name, model } } });
  };

  const addSelectedModel = (): void => {
    if (selection === "") {
      return;
    }
    addAIPlayer(selectionToModelSource(selection), null);
  };

  const fillLobby = (): void => {
    const needed = Math.max(4 - props.players.length, 0);
    for (let i = 0; i < needed; i++) {
      addAIPlayer(selectionToModelSource(selection), null);
    }
  };

  const externalSlots = props.players.filter((p) => p.ai === "External");

  const copyAgentInvite = (): void => {
    let slotName: string;
    const existing = externalSlots[0];
    if (existing !== undefined) {
      slotName = existing.name;
    } else {
      // Reserve a new external slot with a unique name.
      let counter = 1;
      const taken = new Set(props.players.map((p) => p.name));
      while (taken.has(`External AI ${counter}`)) {
        counter += 1;
      }
      slotName = `External AI ${counter}`;
      addAIPlayer("External", slotName);
    }
    const blob = buildAgentInviteBlob(appState.roomName, slotName);
    const done = (): void => {
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    };
    if (navigator.clipboard !== undefined) {
      navigator.clipboard
        .writeText(blob)
        .then(done)
        .catch((e) => {
          console.error("clipboard write failed", e);
        });
    } else {
      const textarea = document.createElement("textarea");
      textarea.value = blob;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      done();
    }
  };

  const uploadWeights = (file: File): void => {
    setUploadError(null);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result as string);
        // Accept either a bare weights object or a preset-style file with a
        // "weights" field.
        const weights = parsed.weights !== undefined ? parsed.weights : parsed;
        const name =
          typeof parsed.name === "string" && parsed.weights !== undefined
            ? parsed.name
            : file.name.replace(/\.json$/i, "");
        fetch("/api/ai_weights", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, weights }),
        })
          .then((r) => {
            if (!r.ok) {
              return r.text().then((t) => {
                throw new Error(t);
              });
            }
            return r.json();
          })
          .then((resp: { id: string }) => {
            refreshModels();
            setSelection(`uploaded:${resp.id}`);
          })
          .catch((e) => setUploadError(`Upload failed: ${e.message}`));
      } catch (e) {
        setUploadError(`Invalid weights file: ${(e as Error).message}`);
      }
    };
    reader.readAsText(file);
  };

  const selectedPreset = models.presets.find(
    (p) => selection === `preset:${p.id}`,
  );

  return (
    <div className="ai-controls">
      <h3>AI players</h3>
      <div>
        <label>
          Model:{" "}
          <select
            value={selection}
            onChange={(e) => setSelection(e.target.value)}
          >
            {models.presets.map((p) => (
              <option value={`preset:${p.id}`} key={p.id}>
                {p.name}
              </option>
            ))}
            {models.uploaded.map((u) => (
              <option value={`uploaded:${u.id}`} key={u.id}>
                {u.name} (uploaded)
              </option>
            ))}
            <option value="external">External agent (websocket)</option>
          </select>
        </label>
        <button
          className="normal"
          onClick={addSelectedModel}
          disabled={selection === ""}
        >
          Add AI player
        </button>
        <button
          className="normal"
          onClick={fillLobby}
          disabled={selection === "" || props.players.length >= 4}
        >
          Fill lobby with AI
        </button>
      </div>
      {selectedPreset !== undefined && (
        <p>
          <small>{selectedPreset.description}</small>
        </p>
      )}
      <div>
        <label>
          Upload weights:{" "}
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file !== undefined) {
                uploadWeights(file);
              }
              e.target.value = "";
            }}
          />
        </label>
        {uploadError !== null && (
          <p>
            <small style={{ color: "red" }}>{uploadError}</small>
          </p>
        )}
      </div>
      <div>
        <button className="normal" onClick={copyAgentInvite}>
          {copied
            ? "Copied!"
            : externalSlots.length > 0
              ? "Copy agent invite"
              : "Copy agent invite (reserves a slot)"}
        </button>
        {externalSlots.length > 0 && (
          <small>
            {" "}
            External slot{externalSlots.length > 1 ? "s" : ""}:{" "}
            {externalSlots.map((p) => p.name).join(", ")}
          </small>
        )}
      </div>
      {props.players.some((p) => p.ai !== null && p.ai !== undefined) && (
        <p>
          <small>
            AI in lobby:{" "}
            {props.players
              .filter((p) => p.ai !== null && p.ai !== undefined)
              .map(
                (p) => `${p.name} (${modelSourceLabel(p.ai as ModelSource)})`,
              )
              .join(", ")}
          </small>
        </p>
      )}
    </div>
  );
};

export default AIControls;
