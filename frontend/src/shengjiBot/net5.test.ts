/**
 * Verifies the Net forward pass and model loading against ground truth dumped
 * from the reference engine (testdata/gen_net5_gt.py). Covers the six new
 * format-5 levels (static/models) and the five old format-3 levels (testdata),
 * the latter exercising the old-format first-layer padding path.
 *
 * Feature bytes are compared exactly elsewhere; net outputs are float32 in
 * the engine and float64-accumulated here, so they are compared with a small
 * tolerance that absorbs summation-order differences.
 */
import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, padModelToCurrent, Net } from "./net";

interface NetCase {
  x: number[];
  y: number[];
}

interface ModelEntry {
  file: string;
  format: number;
  name: string;
  tier: number;
  goal: number[];
  worlds: number;
  params: number;
  params_file: number | null;
  play_layers: [number[], number[]][];
  setup_layers: [number[], number[]][];
  play_inputs: number;
  setup_inputs: number;
  play_cases: NetCase[];
  setup_cases: NetCase[];
  belief_layers?: [number[], number[]][];
  belief_inputs?: number;
  belief_cases?: NetCase[];
}

const gt = JSON.parse(
  fs.readFileSync(path.join(__dirname, "testdata", "format5_net.json"), "utf-8"),
) as { models: ModelEntry[] };

const modelPath = (entry: ModelEntry): string =>
  entry.format === 5
    ? path.join(__dirname, "..", "..", "static", "models", entry.file)
    : path.join(__dirname, "testdata", entry.file);

const TOL_ABS = 2e-5;
const TOL_REL = 2e-4;

function checkCases(net: Net, cases: NetCase[], label: string): number {
  let worst = 0;
  for (const c of cases) {
    const x = Uint8Array.from(c.x);
    const y = net.forwardBytes(x);
    expect(y.length).toBe(c.y.length);
    for (let i = 0; i < y.length; i++) {
      const diff = Math.abs(y[i] - c.y[i]);
      worst = Math.max(worst, diff);
      expect(diff).toBeLessThanOrEqual(TOL_ABS + TOL_REL * Math.abs(c.y[i]));
    }
  }
  return worst;
}

describe("format5 net ground truth", () => {
  let worstOverall = 0;

  for (const entry of gt.models) {
    it(`loads and runs ${entry.file} (format ${entry.format}, ${entry.name})`, async () => {
      const buf = fs.readFileSync(modelPath(entry));
      const parsed = await parseNpz(new Uint8Array(buf));
      // The fixture was dumped from the reference engine, which pads older
      // formats at load time; mirror that here.
      const model = padModelToCurrent(modelFromNpz(parsed));

      expect(model.meta.name).toBe(entry.name);
      expect(model.meta.tier).toBe(entry.tier);
      expect(model.meta.worlds).toBe(entry.worlds);
      expect(model.meta.goal).toEqual(entry.goal);
      expect(model.meta.format).toBe(entry.format);

      // Layer shapes as saved in the file.
      const shapes = (net: Net) =>
        net.layers.map((l) => [
          [l.inputs, l.outputs],
          [l.outputs],
        ]);
      expect(shapes(model.play)).toEqual(entry.play_layers);
      expect(shapes(model.setup)).toEqual(entry.setup_layers);
      if (entry.belief_layers !== undefined) {
        expect(model.belief).not.toBeNull();
        expect(shapes(model.belief as Net)).toEqual(entry.belief_layers);
      } else {
        expect(model.belief).toBeNull();
      }

      // Input widths after padding to the current format.
      expect(model.play.inputs).toBe(entry.play_inputs);
      expect(model.setup.inputs).toBe(entry.setup_inputs);

      // Parameter count matches the loaded (padded) networks; for current
      // format files it also matches the file's own meta count.
      const params =
        model.play.parameterCount() +
        model.setup.parameterCount() +
        (model.belief?.parameterCount() ?? 0);
      expect(params).toBe(entry.params);
      if (entry.format === 5 && entry.params_file !== null) {
        expect(params).toBe(entry.params_file);
      }

      worstOverall = Math.max(
        worstOverall,
        checkCases(model.play, entry.play_cases, `${entry.file} play`),
        checkCases(model.setup, entry.setup_cases, `${entry.file} setup`),
      );
      if (entry.belief_cases !== undefined && model.belief !== null) {
        worstOverall = Math.max(
          worstOverall,
          checkCases(model.belief, entry.belief_cases, `${entry.file} belief`),
        );
      }
    });
  }

  it("reports the worst absolute output difference", () => {
    console.log(`worst net output abs diff: ${worstOverall}`);
    expect(worstOverall).toBeLessThanOrEqual(TOL_ABS + TOL_REL);
  });
});
