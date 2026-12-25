import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, netFromTensors, Net } from "./net";

const TESTDATA = path.join(__dirname, "testdata");

function readFixture(name: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(path.join(TESTDATA, name)));
}

describe("npz parser", () => {
  it("parses the bundled level1 model", async () => {
    const parsed = await parseNpz(readFixture("level1.npz"));
    expect(parsed.meta.name).toBe("level1");
    expect(parsed.meta.format).toBe(3);
    expect(parsed.meta.tier).toBe(1);
    expect((parsed.meta.dims as any).play_state).toBe(1352);
    expect((parsed.meta.dims as any).play_action).toBe(204);
    expect((parsed.meta.dims as any).setup).toBe(433);
    expect(parsed.tensors.play_w0.shape).toEqual([1556, 32]);
    expect(parsed.tensors.play_b0.shape).toEqual([32]);
    expect(parsed.tensors.setup_w0.shape).toEqual([433, 32]);
    // float16 weights converted to float32
    expect(parsed.tensors.play_w0.data).toBeInstanceOf(Float32Array);
    expect(parsed.tensors.play_w0.data.length).toBe(1556 * 32);
  });

  it("builds a validated model with play/setup nets", async () => {
    const parsed = await parseNpz(readFixture("level1.npz"));
    const model = modelFromNpz(parsed);
    expect(model.play.inputs).toBe(1556);
    expect(model.play.outputs).toBe(3);
    expect(model.setup.inputs).toBe(433);
    expect(model.meta.goal).toHaveLength(3);
    expect(model.memoryBytes).toBeGreaterThan(0);
    expect(model.belief).toBeNull();
  });

  it("rejects unsupported formats", async () => {
    const parsed = await parseNpz(readFixture("level1.npz"));
    parsed.meta.format = 99;
    expect(() => modelFromNpz(parsed)).toThrow(/unsupported model format/);
  });
});

describe("net inference vs numpy ground truth", () => {
  it("matches the Cython engine outputs for level1", async () => {
    const parsed = await parseNpz(readFixture("level1.npz"));
    const gt = JSON.parse(
      fs.readFileSync(path.join(TESTDATA, "level1_net.json"), "utf8"),
    );
    const play = netFromTensors(parsed.tensors, "play");
    const setup = netFromTensors(parsed.tensors, "setup");

    for (const c of gt.play_cases) {
      const y = play.forwardBytes(new Uint8Array(c.x));
      expect(y.length).toBe(3);
      for (let i = 0; i < 3; i++) {
        expect(y[i]).toBeCloseTo(c.y[i], 3);
      }
    }
    for (const c of gt.setup_cases) {
      const y = setup.forwardBytes(new Uint8Array(c.x));
      for (let i = 0; i < 3; i++) {
        expect(y[i]).toBeCloseTo(c.y[i], 3);
      }
    }
  });

  it("validates layer shapes", () => {
    expect(
      () =>
        new Net([
          {
            w: new Float32Array(6),
            b: new Float32Array(3),
            inputs: 2,
            outputs: 3,
          },
          {
            w: new Float32Array(12),
            b: new Float32Array(4),
            inputs: 3,
            outputs: 4,
          },
        ]),
    ).not.toThrow();
    expect(
      () =>
        new Net([
          {
            w: new Float32Array(6),
            b: new Float32Array(3),
            inputs: 2,
            outputs: 3,
          },
          {
            w: new Float32Array(20),
            b: new Float32Array(4),
            inputs: 5,
            outputs: 4,
          },
        ]),
    ).toThrow(/do not connect/);
  });

  it("benchmarks forward passes (informational)", async () => {
    const parsed = await parseNpz(readFixture("level1.npz"));
    const play = netFromTensors(parsed.tensors, "play");
    const x = new Uint8Array(play.inputs);
    for (let i = 0; i < x.length; i += 7) x[i] = 100;
    const start = Date.now();
    const n = 200;
    for (let i = 0; i < n; i++) play.forwardBytes(x);
    const ms = (Date.now() - start) / n;
    console.log(`level1 play net: ${ms.toFixed(3)} ms/forward`);
    expect(ms).toBeLessThan(50);
  });
});
