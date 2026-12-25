import * as React from "react";

import { AppStateContext } from "./AppStateProvider";
import { WebsocketContext } from "./WebsocketProvider";
import { buildAgentInviteBlob } from "./agentInvite";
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
  const [agentCount, setAgentCount] = React.useState<number>(1);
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
    const count = Math.max(1, Math.min(Math.floor(agentCount) || 1, 8));
    // Reuse existing external slots first, then reserve additional slots
    // with unique names so one prompt can control several players.
    const names = externalSlots.map((p) => p.name).slice(0, count);
    const taken = new Set(props.players.map((p) => p.name));
    let counter = 1;
    while (names.length < count) {
      let name = `External AI ${counter}`;
      while (taken.has(name)) {
        counter += 1;
        name = `External AI ${counter}`;
      }
      taken.add(name);
      names.push(name);
      addAIPlayer("External", name);
      counter += 1;
    }
    const blob = buildAgentInviteBlob(appState.roomName, names);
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
      {selection === "external" && (
        <>
          <p>
            <small style={{ color: "#b45309" }}>
              Warning: external agents are LLM-driven and can use a lot of
              tokens while thinking and playing — keep an eye on usage.
            </small>
          </p>
          {agentCount > 1 && (
            <p>
              <small style={{ color: "#b45309" }}>
                Warning: with multiple external agents, the copied prompt
                instructs them to strictly not cheat off each other, but
                cheating is still possible — a single controlling agent could
                share information between its subagents.
              </small>
            </p>
          )}
        </>
      )}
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
        <label>
          Players to control:{" "}
          <input
            type="number"
            min={1}
            max={8}
            value={agentCount}
            onChange={(e) => setAgentCount(Number(e.target.value))}
            style={{ width: "4em" }}
          />
        </label>
        <button className="normal" onClick={copyAgentInvite}>
          {copied
            ? "Copied!"
            : agentCount > 1
              ? `Copy agent invite (controls ${agentCount} players)`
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
