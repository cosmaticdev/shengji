import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz } from "./net";
import { benchmarkModel, benchmarkWarnings, formatBytes } from "./benchmark";

describe("benchmark", () => {
  it("measures level1 and level3 decision latency and reports warnings", async () => {
    for (const name of ["level1", "level3"]) {
      const parsed = await parseNpz(
        fs.readFileSync(path.join(__dirname, "testdata", `${name}.npz`)),
      );
      const model = modelFromNpz(parsed);
      const result = benchmarkModel(model);
      console.log(
        `${name}: ${result.msPerMove.toFixed(2)} ms/move (max ${result.maxMsPerMove.toFixed(2)}), ` +
          `${result.candidatesPerMove.toFixed(0)} candidates/move, ` +
          `${result.parameterCount} params, ${formatBytes(result.memoryBytes)}`,
      );
      expect(result.decisions).toBe(4);
      expect(result.msPerMove).toBeGreaterThan(0);
      expect(result.candidatesPerMove).toBeGreaterThan(0);
      expect(result.memoryBytes).toBeGreaterThan(0);
      const warnings = benchmarkWarnings(result, model.meta.worlds);
      console.log(`${name} warnings:`, JSON.stringify(warnings));
    }
  }, 30000);
});
