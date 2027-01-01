import * as React from "react";

import { AppStateContext } from "./AppStateProvider";
import { WebsocketContext } from "./WebsocketProvider";
import { buildAgentInviteBlob } from "./agentInvite";
import { ModelSource, Player } from "./gen-types";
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
import { countNumericLeaves, customModelLabel, isObject } from "./modelLabel";
import { BUILTIN_MODELS, builtinModelById } from "./shengjiBot/builtinModels";
import { searchBudget } from "./shengjiBot/search";

import type { JSX } from "react";

interface IProps {
  players: Player[];
}

type ModelSelection = string; // "browser:<id>" | "uploaded:<id>" | "custom" | "external"

const selectionToModelSource = (selection: ModelSelection): ModelSource => {
  if (selection === "external") {
    return "External";
  }
  const [kind, id] = selection.split(":", 2);
  if (kind === "uploaded") {
    return { Uploaded: id };
  }
  return { Browser: id };
};

const modelSourceLabel = (model: ModelSource): string => {
  if (model === "External") {
    return "external agent";
  }
  if ("Browser" in model) {
    const builtin = builtinModelById(model.Browser);
    return builtin !== undefined
      ? builtin.name
      : `browser model ${model.Browser}`;
  }
  if ("Preset" in model) {
    return `preset ${model.Preset} (no longer supported)`;
  }
  return `uploaded ${model.Uploaded}`;
};

const AIControls = (props: IProps): JSX.Element => {
  const { send } = React.useContext(WebsocketContext);
  const { state: appState } = React.useContext(AppStateContext);
  const [localModels, setLocalModels] = React.useState<StoredModelInfo[]>([]);
  const [selection, setSelection] = React.useState<ModelSelection>("");
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState<boolean>(false);
  const [aiName, setAiName] = React.useState<string>("");
  const [uncheckedSlots, setUncheckedSlots] = React.useState<Set<number>>(
    new Set(),
  );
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
    listModels()
      .then(setLocalModels)
      .catch((e) => console.error("failed to list local models", e));
    setSelection((prev) =>
      prev === "" ? `browser:${BUILTIN_MODELS[0].id}` : prev,
    );
  }, []);

  React.useEffect(() => {
    refreshModels();
  }, [refreshModels]);

  const addAIPlayer = (model: ModelSource, name: string | null): void => {
    send({ Action: { AddAIPlayer: { name, model } } });
  };

  const addSelectedModel = (): void => {
    if (selection === "" || selection === "custom") {
      return;
    }
    addAIPlayer(
      selectionToModelSource(selection),
      aiName.trim() === "" ? null : aiName.trim(),
    );
  };

  const fillLobby = (): void => {
    if (selection === "" || selection === "custom") {
      return;
    }
    const needed = Math.max(4 - props.players.length, 0);
    for (let i = 0; i < needed; i++) {
      // The server auto-suffixes duplicate names ("Name 2", "Name 3", ...).
      addAIPlayer(
        selectionToModelSource(selection),
        aiName.trim() === "" ? null : aiName.trim(),
      );
    }
  };

  const externalSlots = props.players.filter((p) => p.ai === "External");
  const checkedSlots = externalSlots.filter((p) => !uncheckedSlots.has(p.id));
  // Players to control is determined automatically from the checked slots;
  // at least one slot is always controlled (a new one is reserved if none
  // are checked).
  const inviteCount = Math.max(checkedSlots.length, 1);

  const toggleSlot = (id: number, checked: boolean): void => {
    setUncheckedSlots((prev) => {
      const next = new Set(Array.from(prev));
      if (checked) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const copyAgentInvite = (): void => {
    // Control the checked external slots; reserve a new slot when none are
    // checked. Reserved slots use the custom AI name when one is set.
    const names = checkedSlots.map((p) => p.name);
    const customBase = aiName.trim();
    const base = customBase === "" ? "External AI" : customBase;
    const taken = new Set(props.players.map((p) => p.name));
    let counter = 1;
    while (names.length < inviteCount) {
      let name =
        counter === 1 && customBase !== "" ? customBase : `${base} ${counter}`;
      while (taken.has(name)) {
        counter += 1;
        name = `${base} ${counter}`;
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
    file
      .arrayBuffer()
      .then((buf) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder().decode(buf));
        } catch (e) {
          throw new Error(`invalid JSON: ${(e as Error).message}`);
        }
        // Accept either a bare weights object or a file with a "weights"
        // field (optionally carrying "name"/"description" metadata).
        const obj = isObject(parsed) ? parsed : {};
        const weights = obj.weights !== undefined ? obj.weights : parsed;
        if (!isObject(weights)) {
          throw new Error("not a weights object");
        }
        // The display name comes from the file itself when present.
        const name =
          obj.weights !== undefined &&
          typeof obj.name === "string" &&
          obj.name !== ""
            ? obj.name
            : file.name.replace(/\.json$/i, "");
        const params = countNumericLeaves(weights);
        return saveModel("uploaded", name, buf, params).then((id) => {
          refreshModels();
          setSelection(`uploaded:${id}`);
        });
      })
      .catch((e) => setUploadError(`Upload failed: ${(e as Error).message}`));
  };

  const uploadNpz = (file: File): void => {
    setNpzError(null);
    setNpzInfo(null);
    setNpzBusy(true);
    const fallbackName = file.name.replace(/\.npz$/i, "");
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
        // The display name comes from the file's own metadata when present.
        const name =
          typeof model.meta.name === "string" && model.meta.name !== ""
            ? model.meta.name
            : fallbackName;
        return saveModel("browser", name, buf, result.parameterCount).then(
          (id) => ({ id, name, model, result, warnings }),
        );
      })
      .then(({ id, name, model, result, warnings }) => {
        setNpzInfo({ name, model, result, warnings });
        refreshModels();
        setSelection(`browser:${id}`);
      })
      .catch((e) => setNpzError(`Model upload failed: ${(e as Error).message}`))
      .finally(() => setNpzBusy(false));
  };

  const selectedBuiltin = BUILTIN_MODELS.find(
    (m) => selection === `browser:${m.id}`,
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
            {BUILTIN_MODELS.map((m) => (
              <option value={`browser:${m.id}`} key={m.id}>
                {m.name}
              </option>
            ))}
            {localModels.map((m) => (
              <option value={`${m.kind}:${m.id}`} key={m.id}>
                {customModelLabel(m)}
              </option>
            ))}
            <option value="custom">Custom (upload a model)</option>
            <option value="external">External agent (websocket)</option>
          </select>
        </label>
        <label>
          AI name (optional):{" "}
          <input
            type="text"
            value={aiName}
            maxLength={24}
            placeholder="auto-generated"
            onChange={(e) => setAiName(e.target.value)}
            style={{ width: "12em" }}
          />
        </label>
        <button
          className="normal"
          onClick={addSelectedModel}
          disabled={selection === "" || selection === "custom"}
        >
          Add AI player
        </button>
        <button
          className="normal"
          onClick={fillLobby}
          disabled={
            selection === "" ||
            selection === "custom" ||
            props.players.length >= 4
          }
        >
          Fill lobby with AI
        </button>
      </div>
      {selectedBuiltin !== undefined && (
        <p>
          <small>
            {selectedBuiltin.blurb} Tier {selectedBuiltin.tier},{" "}
            {selectedBuiltin.parameters.toLocaleString()} parameters.
          </small>
        </p>
      )}
      {selection === "custom" && (
        <div>
          <div>
            <label>
              Upload weights (.json):{" "}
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
          </div>
        </div>
      )}
      {npzInfo !== null && (
        <div>
          <p>
            <small>
              Model <b>{npzInfo.name}</b>: tier {npzInfo.model.meta.tier},{" "}
              {npzInfo.result.parameterCount.toLocaleString()} parameters,{" "}
              {formatBytes(npzInfo.result.memoryBytes)} of weights. Benchmark:{" "}
              <b>{npzInfo.result.msPerMove.toFixed(1)} ms/move</b> (worst{" "}
              {npzInfo.result.maxMsPerMove.toFixed(1)} ms, ~{" "}
              {npzInfo.result.candidatesPerMove.toFixed(0)} candidates/move over{" "}
              {npzInfo.result.decisions} situations). The model runs entirely in
              your browser while you are in the room.{" "}
              <button className="normal" onClick={() => setNpzInfo(null)}>
                Dismiss
              </button>
            </small>
          </p>
          {npzInfo.warnings.verySlow && (
            <p>
              <small style={{ color: "red" }}>
                Warning: this model is slow (
                {npzInfo.result.msPerMove.toFixed(0)} ms/move). Moves may take a
                noticeable moment; slower machines will be worse.
              </small>
            </p>
          )}
          {npzInfo.warnings.slow && !npzInfo.warnings.verySlow && (
            <p>
              <small style={{ color: "#b45309" }}>
                Caution: this model takes {npzInfo.result.msPerMove.toFixed(0)}{" "}
                ms/move on this machine.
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
          {npzInfo.model.meta.worlds > 0 &&
            npzInfo.result.searchMsPerMove !== null && (
              <p>
                <small>
                  Look-ahead search (worlds={npzInfo.model.meta.worlds} in the
                  reference engine; the browser runs a lite budget of{" "}
                  {searchBudget(npzInfo.model).worlds} worlds x top{" "}
                  {searchBudget(npzInfo.model).width} candidates):{" "}
                  <b>{npzInfo.result.searchMsPerMove.toFixed(0)} ms/move</b>
                  {npzInfo.result.searchMaxMsPerMove !== null &&
                    ` (worst ${npzInfo.result.searchMaxMsPerMove.toFixed(0)} ms)`}
                  .
                </small>
              </p>
            )}
          {npzInfo.warnings.searchVerySlow && (
            <p>
              <small style={{ color: "red" }}>
                Warning: this model's look-ahead search takes{" "}
                {npzInfo.result.searchMsPerMove?.toFixed(0)} ms/move on this
                machine. Moves will feel slow; slower machines will be worse.
              </small>
            </p>
          )}
          {npzInfo.warnings.searchSlow && !npzInfo.warnings.searchVerySlow && (
            <p>
              <small style={{ color: "#b45309" }}>
                Caution: this model's look-ahead search takes{" "}
                {npzInfo.result.searchMsPerMove?.toFixed(0)} ms/move on this
                machine.
              </small>
            </p>
          )}
        </div>
      )}
      {selection === "external" && (
        <>
          <p>
            <small style={{ color: "#b45309" }}>
              Warning: external agents are LLM-driven and can use a lot of
              tokens while thinking and playing — keep an eye on usage.
            </small>
          </p>
          {inviteCount > 1 && (
            <p>
              <small style={{ color: "#b45309" }}>
                Warning: with multiple external agents, the copied prompt
                instructs them to strictly not cheat off each other, but
                cheating is still possible — a single controlling agent could
                share information between its subagents.
              </small>
            </p>
          )}
          <div>
            <small>
              Players to control: {inviteCount} (set automatically from the
              checked slots; a new slot is reserved when none are checked)
            </small>
            {externalSlots.length > 0 && (
              <div>
                {externalSlots.map((p) => (
                  <label key={p.id} style={{ display: "block" }}>
                    <input
                      type="checkbox"
                      checked={!uncheckedSlots.has(p.id)}
                      onChange={(e) => toggleSlot(p.id, e.target.checked)}
                    />{" "}
                    Control {p.name}
                  </label>
                ))}
              </div>
            )}
            <button className="normal" onClick={copyAgentInvite}>
              {copied
                ? "Copied!"
                : inviteCount > 1
                  ? `Copy agent invite (controls ${inviteCount} players)`
                  : checkedSlots.length === 0
                    ? "Copy agent invite (reserves a slot)"
                    : "Copy agent invite"}
            </button>
          </div>
        </>
      )}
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
