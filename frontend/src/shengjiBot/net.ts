/**
 * MLP inference for Shengji-Bot networks, ported from engine/net.pyx.
 *
 * Weights are stored row-major shaped (inputs, outputs). The first layer is
 * accumulated from the non-zero inputs only; every later layer applies ReLU
 * to its input (only positive units contribute) and the final layer is
 * linear. Byte features are scaled by 1/100 (features.ONE) before inference.
 */

import type { NpzTensor } from "./npz";

export interface NetLayer {
  w: Float32Array;
  b: Float32Array;
  inputs: number;
  outputs: number;
}

export const FEATURE_SCALE = 100;

export class Net {
  readonly layers: NetLayer[];
  readonly inputs: number;
  readonly outputs: number;

  constructor(layers: NetLayer[]) {
    if (layers.length < 2) throw new Error("a net needs at least 2 layers");
    for (let i = 0; i < layers.length; i++) {
      const l = layers[i];
      if (l.w.length !== l.inputs * l.outputs || l.b.length !== l.outputs) {
        throw new Error(`layer ${i}: weight/bias shape mismatch`);
      }
      if (i > 0 && layers[i - 1].outputs !== l.inputs) {
        throw new Error(`layer ${i}: layers do not connect`);
      }
    }
    this.layers = layers;
    this.inputs = layers[0].inputs;
    this.outputs = layers[layers.length - 1].outputs;
  }

  /** Forward pass on already-scaled (feature/100) inputs. */
  forward(x: Float32Array): Float32Array {
    if (x.length !== this.inputs) {
      throw new Error(`wrong input width ${x.length}, expected ${this.inputs}`);
    }
    const acc = this.beginAcc();
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      if (v === 0) continue;
      const row = i * this.layers[0].outputs;
      const w = this.layers[0].w;
      for (let j = 0; j < this.layers[0].outputs; j++) acc[j] += v * w[row + j];
    }
    return this.finishAcc(acc);
  }

  /** Forward pass on raw byte features (0..250); scales by 1/100 internally. */
  forwardBytes(x: Uint8Array): Float32Array {
    const acc = this.beginAcc();
    this.inputBytes(acc, x, 0);
    return this.finishAcc(acc);
  }

  /**
   * Starts a first-layer accumulator at the first bias, as net_begin does.
   * Candidate plays share a state, so its contribution is computed once per
   * decision and each candidate adds its own features on top.
   */
  beginAcc(): Float32Array {
    return this.layers[0].b.slice();
  }

  /**
   * Accumulates a chunk of raw byte features into a first-layer accumulator.
   * `inputOffset` is the position of chunk[0] in the network's input vector.
   * Zero bytes contribute nothing, as in net_input.
   */
  inputBytes(acc: Float32Array, chunk: Uint8Array, inputOffset: number): void {
    const first = this.layers[0];
    const h = first.outputs;
    const w = first.w;
    for (let j = 0; j < chunk.length; j++) {
      const v = chunk[j];
      if (v === 0) continue;
      const row = (inputOffset + j) * h;
      const scaled = v / FEATURE_SCALE;
      for (let k = 0; k < h; k++) acc[k] += scaled * w[row + k];
    }
  }

  /** Runs layers 1..end over a first-layer accumulator, as net_finish does. */
  finishAcc(acc: Float32Array): Float32Array {
    let src = acc;
    for (let l = 1; l < this.layers.length; l++) {
      const layer = this.layers[l];
      const dst = new Float32Array(layer.outputs);
      dst.set(layer.b);
      for (let i = 0; i < layer.inputs; i++) {
        const v = src[i];
        if (v <= 0) continue; // ReLU: only positive units contribute
        const row = i * layer.outputs;
        for (let j = 0; j < layer.outputs; j++) dst[j] += v * layer.w[row + j];
      }
      src = dst;
    }
    return src;
  }

  /** Total parameter count (weights + biases), for memory estimates. */
  parameterCount(): number {
    return this.layers.reduce((n, l) => n + l.w.length + l.b.length, 0);
  }
}

/** Builds a Net from parsed npz tensors named `<prefix>_w<i>` / `<prefix>_b<i>`. */
export function netFromTensors(
  tensors: Record<string, NpzTensor>,
  prefix: string,
): Net {
  const layers: NetLayer[] = [];
  for (let i = 0; ; i++) {
    const w = tensors[`${prefix}_w${i}`];
    const b = tensors[`${prefix}_b${i}`];
    if (!w || !b) break;
    if (w.shape.length !== 2)
      throw new Error(`${prefix}_w${i}: expected a matrix`);
    layers.push({
      w: w.data,
      b: b.data,
      inputs: w.shape[0],
      outputs: w.shape[1],
    });
  }
  return new Net(layers);
}

/** A parsed Shengji-Bot model: metadata plus its play/setup(/belief) nets. */
export interface ShengjiBotModel {
  meta: {
    name: string;
    tier: number;
    goal: [number, number, number];
    worlds: number;
    width: number;
    depth: number;
    format: number;
    params?: number;
    dims: {
      play_state: number;
      play_action: number;
      setup: number;
      one: number;
    };
    info?: unknown;
  };
  play: Net;
  setup: Net;
  belief: Net | null;
  /** Approximate memory footprint of the weights in bytes (float32). */
  memoryBytes: number;
}

/** Feature dims per model format (engine/features.pxd; format 5 is current). */
export interface FormatDims {
  play_state: number;
  play_action: number;
  setup: number;
}

export const FORMAT_DIMS: Record<number, FormatDims> = {
  3: { play_state: 1352, play_action: 204, setup: 433 },
  4: { play_state: 1484, play_action: 262, setup: 515 },
  5: { play_state: 1730, play_action: 270, setup: 695 },
};

export const CURRENT_FORMAT = 5;

/** Which feature parts feed each network (model.py PARTS). */
const NET_PARTS: Record<string, (keyof FormatDims)[]> = {
  play: ["play_state", "play_action"],
  setup: ["setup"],
  belief: ["play_state"],
};

/**
 * Expands a first layer from an older format's input layout to the current
 * one, as model.py add_inputs does: each part's old rows keep their order at
 * the start of that part's new block and the added rows stay zero, so
 * predictions are unchanged.
 */
function padFirstLayer(
  layers: NetLayer[],
  parts: (keyof FormatDims)[],
  from: FormatDims,
  to: FormatDims,
): NetLayer[] {
  const [first, ...rest] = layers;
  const totalFrom = parts.reduce((a, p) => a + from[p], 0);
  const totalTo = parts.reduce((a, p) => a + to[p], 0);
  if (first.inputs !== totalFrom || totalFrom === totalTo) return layers;
  const w = new Float32Array(totalTo * first.outputs);
  let oldAt = 0;
  let newAt = 0;
  for (const p of parts) {
    for (let i = 0; i < from[p]; i++) {
      w.set(
        first.w.subarray(
          (oldAt + i) * first.outputs,
          (oldAt + i + 1) * first.outputs,
        ),
        (newAt + i) * first.outputs,
      );
    }
    oldAt += from[p];
    newAt += to[p];
  }
  return [{ ...first, w, inputs: totalTo }, ...rest];
}

/** Nets of a parsed model, padded to the current format when it is older. */
function netsFromTensors(
  tensors: Record<string, NpzTensor>,
): { play: Net; setup: Net; belief: Net | null } {
  const play = netFromTensors(tensors, "play");
  const setup = netFromTensors(tensors, "setup");
  const hasBelief = Object.keys(tensors).some((k) => k.startsWith("belief_w"));
  const belief = hasBelief ? netFromTensors(tensors, "belief") : null;
  return { play, setup, belief };
}

/**
 * Pads a model's first layers from its own format's input layout to the
 * current one, as model.py add_inputs does when the reference engine loads an
 * older file: each part's old rows keep their order at the start of that
 * part's new block and the added rows stay zero, so predictions are
 * unchanged. No-op for current-format models. The feature encoder must emit
 * the current layout for padded models to be usable.
 */
export function padModelToCurrent(model: ShengjiBotModel): ShengjiBotModel {
  const from = FORMAT_DIMS[model.meta.format];
  const to = FORMAT_DIMS[CURRENT_FORMAT];
  if (from === undefined || from === to) return model;
  const pad = (net: Net | null, prefix: string): Net | null =>
    net === null
      ? null
      : new Net(padFirstLayer(net.layers, NET_PARTS[prefix], from, to));
  const play = pad(model.play, "play") as Net;
  const setup = pad(model.setup, "setup") as Net;
  const belief = pad(model.belief, "belief");
  const memoryBytes =
    4 *
    (play.parameterCount() +
      setup.parameterCount() +
      (belief?.parameterCount() ?? 0));
  return { ...model, play, setup, belief, memoryBytes };
}

export function modelFromNpz(parsed: {
  meta: Record<string, unknown>;
  tensors: Record<string, NpzTensor>;
}): ShengjiBotModel {
  const meta = parsed.meta as ShengjiBotModel["meta"];
  const dims = FORMAT_DIMS[meta.format];
  if (dims === undefined) {
    throw new Error(`unsupported model format ${meta.format}`);
  }
  if (
    meta.dims.play_state !== dims.play_state ||
    meta.dims.play_action !== dims.play_action ||
    meta.dims.setup !== dims.setup ||
    meta.dims.one !== FEATURE_SCALE
  ) {
    throw new Error("model dims do not match its format");
  }
  const { play, setup, belief } = netsFromTensors(parsed.tensors);
  if (play.inputs !== meta.dims.play_state + meta.dims.play_action) {
    throw new Error(
      `play net expects ${play.inputs} inputs but dims say ${meta.dims.play_state + meta.dims.play_action}`,
    );
  }
  if (setup.inputs !== meta.dims.setup) {
    throw new Error(
      `setup net expects ${setup.inputs} inputs but dims say ${meta.dims.setup}`,
    );
  }
  const memoryBytes =
    4 *
    (play.parameterCount() +
      setup.parameterCount() +
      (belief?.parameterCount() ?? 0));
  return { meta, play, setup, belief, memoryBytes };
}
