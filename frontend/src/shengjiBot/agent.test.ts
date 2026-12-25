import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, ShengjiBotModel } from "./net";
import { roundFromFlatState } from "./round";
import { flatFromPosition, loadGroundTruth, GTPosition } from "./testutil";
import { scorePlays, choosePlay, argmax, goalValue } from "./agent";

interface NetOutputPosition {
  position_id: string;
  turn: number;
  tier: number;
  n_candidates_dumped: number;
  candidates: {
    index: number;
    cards: number[];
    output: number[];
    value: number;
  }[];
}

interface AgentChoice {
  position_id: string;
  candidates: number[][];
  n_candidates: number;
  values_by_candidate_index: number[];
  chosen_index: number;
  chosen_cards: number[];
}

const gt = loadGroundTruth() as unknown as {
  positions: GTPosition[];
  follow: unknown[];
};
const rawGt = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "ground_truth.json"),
    "utf-8",
  ),
) as {
  net_outputs: {
    model: string;
    tier: number;
    goal: [number, number, number];
    positions: NetOutputPosition[];
  };
  agent_choices: AgentChoice[];
};

let model: ShengjiBotModel;

beforeAll(async () => {
  const parsed = await parseNpz(
    fs.readFileSync(path.join(__dirname, "testdata", "level3.npz")),
  );
  model = modelFromNpz(parsed);
});

describe("agent decisions vs Cython ground truth (level3)", () => {
  it("loads the level3 model with matching metadata", () => {
    expect(model.meta.name).toBe("level3");
    expect(model.meta.tier).toBe(rawGt.net_outputs.tier);
    expect(model.meta.goal[0]).toBeCloseTo(rawGt.net_outputs.goal[0], 6);
    expect(model.meta.goal[1]).toBeCloseTo(rawGt.net_outputs.goal[1], 6);
    expect(model.meta.goal[2]).toBeCloseTo(rawGt.net_outputs.goal[2], 6);
  });

  it("scores every dumped candidate with the same value as the engine", () => {
    let compared = 0;
    for (const pos of rawGt.net_outputs.positions) {
      const gtPos = gt.positions.find((p) => p.id === pos.position_id)!;
      const R = roundFromFlatState(flatFromPosition(gtPos));
      const { cands, q } = scorePlays(R, model, pos.turn);
      // Candidate lists must match exactly (order and cards).
      expect(cands.length).toBe(pos.n_candidates_dumped);
      for (const c of pos.candidates) {
        expect(cands[c.index]).toEqual(c.cards);
        expect(q[c.index]).toBeCloseTo(c.value, 5);
        compared += 1;
      }
    }
    console.log(`agent test: ${compared} candidate values compared`);
  });

  it("chooses the same play as the engine's argmax", () => {
    for (const choice of rawGt.agent_choices) {
      const gtPos = gt.positions.find((p) => p.id === choice.position_id)!;
      const R = roundFromFlatState(flatFromPosition(gtPos));
      const seat = gtPos.turn;
      const { cands, q } = scorePlays(R, model, seat);
      expect(cands.length).toBe(choice.n_candidates);
      for (let i = 0; i < q.length; i++) {
        expect(q[i]).toBeCloseTo(choice.values_by_candidate_index[i], 5);
      }
      expect(argmax(q)).toBe(choice.chosen_index);
      const chosen = choosePlay(R, model, seat);
      expect([...chosen].sort((a, b) => a - b)).toEqual(
        [...choice.chosen_cards].sort((a, b) => a - b),
      );
    }
  });

  it("goalValue dots the goal weights with the heads", () => {
    const out = new Float32Array([0.5, -0.25, 1]);
    const goal: [number, number, number] = [0.2, 0.3, 0.5];
    expect(goalValue(goal, out)).toBeCloseTo(
      0.2 * 0.5 + 0.3 * -0.25 + 0.5 * 1,
      6,
    );
  });
});
