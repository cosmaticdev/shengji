import * as React from "react";

import { AppStateContext } from "./AppStateProvider";
import { WebsocketContext } from "./WebsocketProvider";
import { buildAgentInviteBlob } from "./agentInvite";
import { AiWeights, ModelSource, Player } from "./gen-types";
import { parseNpz } from "./shengjiBot/npz";
import { modelFromNpz, ShengjiBotModel } from "./shengjiBot/net";
import {
  benchmarkModel,
  benchmarkWarnings,
  formatBytes,
  BenchmarkResult,
  BenchmarkWarnings,
} from "./shengjiBot/benchmark";
import { listModels, saveModel, StoredModelInfo } from "./modelStore";

import type { JSX } from "react";

interface PresetModelInfo {
  id: string;
  name: string;
  description: string;
  weights: AiWeights;
}

interface AiModelsResponse {
  presets: PresetModelInfo[];
}

interface IProps {
  players: Player[];
}

type ModelSelection = string; // "preset:<id>" | "uploaded:<id>" | "browser:<id>" | "external"

const selectionToModelSource = (selection: ModelSelection): ModelSource => {
  if (selection === "external") {
    return "External";
  }
  const [kind, id] = selection.split(":", 2);
  if (kind === "uploaded") {
    return { Uploaded: id };
  }
  if (kind === "browser") {
    return { Browser: id };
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
  if ("Browser" in model) {
    return `browser model ${model.Browser}`;
  }
  return `uploaded ${model.Uploaded}`;
};

const AIControls = (props: IProps): JSX.Element => {
  const { send } = React.useContext(WebsocketContext);
  const { state: appState } = React.useContext(AppStateContext);
  const [models, setModels] = React.useState<AiModelsResponse>({
    presets: [],
  });
  const [localModels, setLocalModels] = React.useState<StoredModelInfo[]>([]);
  const [selection, setSelection] = React.useState<ModelSelection>("");
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState<boolean>(false);
  const [agentCount, setAgentCount] = React.useState<number>(1);
  const [npzInfo, setNpzInfo] = React.useState<{
    name: string;
    model: ShengjiBotModel;
    result: BenchmarkResult;
    warnings: BenchmarkWarnings;
  } | null>(null);
  const [npzError, setNpzError] = React.useState<string | null>(null);
  const [npzBusy, setNpzBusy] = React.useState<boolean>(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const npzInputRef = React.useRef<HTMLInputElement>(null);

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
    listModels()
      .then(setLocalModels)
      .catch((e) => console.error("failed to list local models", e));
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
        if (typeof weights !== "object" || weights === null) {
          throw new Error("not a weights object");
        }
        const name =
          typeof parsed.name === "string" && parsed.weights !== undefined
            ? parsed.name
            : file.name.replace(/\.json$/i, "");
        // Saved only in this browser's IndexedDB; never sent to the server.
        const encoded = new TextEncoder().encode(
          JSON.stringify({ name, weights }),
        );
        const bytes = encoded.buffer.slice(
          encoded.byteOffset,
          encoded.byteOffset + encoded.byteLength,
        ) as ArrayBuffer;
        saveModel("uploaded", name, bytes)
          .then((id) => {
            refreshModels();
            setSelection(`uploaded:${id}`);
          })
          .catch((e) => setUploadError(`Upload failed: ${e.message}`));
      } catch (e) {
        setUploadError(`Invalid weights file: ${(e as Error).message}`);
      }
    };
    reader.readAsText(file);
  };

  const uploadNpz = (file: File): void => {
    setNpzError(null);
    setNpzInfo(null);
    setNpzBusy(true);
    const name = file.name.replace(/\.npz$/i, "");
    file
      .arrayBuffer()
      .then((buf) =>
        parseNpz(new Uint8Array(buf)).then((parsed) => ({ buf, parsed })),
      )
      .then(({ buf, parsed }) => {
        const model = modelFromNpz(parsed);
        // Benchmark on synthetic situations so the user sees response speed
        // and memory needs before adding the model to a lobby.
        const result = benchmarkModel(model);
        const warnings = benchmarkWarnings(result, model.meta.worlds);
        // Saved only in this browser's IndexedDB; never sent to the server.
        return saveModel("browser", name, buf).then((id) => ({
          id,
          model,
          result,
          warnings,
        }));
      })
      .then(({ id, model, result, warnings }) => {
        setNpzInfo({ name, model, result, warnings });
        refreshModels();
        setSelection(`browser:${id}`);
      })
      .catch((e) => setNpzError(`Model upload failed: ${(e as Error).message}`))
      .finally(() => setNpzBusy(false));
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
            {localModels
              .filter((m) => m.kind === "uploaded")
              .map((u) => (
                <option value={`uploaded:${u.id}`} key={u.id}>
                  {u.name} (uploaded, saved in this browser)
                </option>
              ))}
            {localModels
              .filter((m) => m.kind === "browser")
              .map((b) => (
                <option value={`browser:${b.id}`} key={b.id}>
                  {b.name} (network, saved in this browser)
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
        <p>
          <small>
            Uploaded files are saved only in this browser (IndexedDB) and run
            locally; they are never sent to the server.
          </small>
        </p>
      </div>
      <div>
        <label>
          Upload Shengji-Bot network (.npz):{" "}
          <input
            ref={npzInputRef}
            type="file"
            accept=".npz,application/octet-stream"
            disabled={npzBusy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file !== undefined) {
                uploadNpz(file);
              }
              e.target.value = "";
            }}
          />
        </label>
        {npzBusy && (
          <p>
            <small>Parsing and benchmarking model...</small>
          </p>
        )}
        {npzError !== null && (
          <p>
            <small style={{ color: "red" }}>{npzError}</small>
          </p>
        )}
        {npzInfo !== null && (
          <div>
            <p>
              <small>
                Model <b>{npzInfo.name}</b>: tier {npzInfo.model.meta.tier},{" "}
                {npzInfo.result.parameterCount.toLocaleString()} parameters,{" "}
                {formatBytes(npzInfo.result.memoryBytes)} of weights. Benchmark:{" "}
                <b>{npzInfo.result.msPerMove.toFixed(1)} ms/move</b> (worst{" "}
                {npzInfo.result.maxMsPerMove.toFixed(1)} ms, ~
                {npzInfo.result.candidatesPerMove.toFixed(0)} candidates/move
                over {npzInfo.result.decisions} situations). The model runs
                entirely in your browser while you are in the room.
              </small>
            </p>
            {npzInfo.warnings.verySlow && (
              <p>
                <small style={{ color: "red" }}>
                  Warning: this model is slow (
                  {npzInfo.result.msPerMove.toFixed(0)} ms/move). Moves may take
                  a noticeable moment; slower machines will be worse.
                </small>
              </p>
            )}
            {npzInfo.warnings.slow && !npzInfo.warnings.verySlow && (
              <p>
                <small style={{ color: "#b45309" }}>
                  Caution: this model takes{" "}
                  {npzInfo.result.msPerMove.toFixed(0)} ms/move on this machine.
                </small>
              </p>
            )}
            {npzInfo.warnings.memoryHuge && (
              <p>
                <small style={{ color: "red" }}>
                  Warning: this model needs{" "}
                  {formatBytes(npzInfo.result.memoryBytes)} of memory for its
                  weights. Very large models can strain or crash browser tabs.
                </small>
              </p>
            )}
            {npzInfo.warnings.memoryHeavy && !npzInfo.warnings.memoryHuge && (
              <p>
                <small style={{ color: "#b45309" }}>
                  Caution: this model needs{" "}
                  {formatBytes(npzInfo.result.memoryBytes)} of memory for its
                  weights.
                </small>
              </p>
            )}
            {npzInfo.warnings.searchDisabled && (
              <p>
                <small style={{ color: "#b45309" }}>
                  Note: this model uses look-ahead search in its reference
                  engine (worlds={npzInfo.model.meta.worlds}). The browser runs
                  it network-only, without search, so it will play weaker than
                  in the reference engine.
                </small>
              </p>
            )}
          </div>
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
