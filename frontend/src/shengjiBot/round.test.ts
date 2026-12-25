import * as fs from "fs";
import * as path from "path";

import { roundFromFlatState, attackPoints, FlatState } from "./round";

// Temporary construction check: compares RoundView summaries against the
// Python engine's table state for every ground-truth position.
const gt = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "ground_truth.json"),
    "utf-8",
  ),
) as { play_positions: FlatState[]; midgame_positions: FlatState[] };

const pySummary = JSON.parse(
  fs.readFileSync("C:/Users/cael/Desktop/gt_summary_python.json", "utf-8"),
) as Record<
  string,
  {
    turn: number;
    trick: [number, number[]][];
    trick_winner: number;
    points: number[];
    phase: string;
    hand_sizes: number[];
    attack_points: number;
    teams: (string | null)[];
  }
>;

describe("roundFromFlatState construction", () => {
  it("matches the Python table state for every position", () => {
    const positions = [
      ...gt.play_positions.map((p) => ({
        ...p,
        id: (p as { id?: string }).id,
      })),
      ...gt.midgame_positions.map((p) => ({
        ...p,
        id: (p as { id?: string }).id,
      })),
    ];
    for (const pos of positions) {
      const id = (pos as unknown as { id: string }).id;
      const R = roundFromFlatState(pos as unknown as FlatState);
      const py = pySummary[id];
      expect(R.turn).toBe(py.turn);
      expect(R.winner).toBe(py.trick_winner);
      expect(R.phase).toBe(py.phase);
      expect(R.pts.slice(0, R.n)).toEqual(py.points);
      expect(R.hn.slice(0, R.n)).toEqual(py.hand_sizes);
      expect(attackPoints(R)).toBe(py.attack_points);
      const teams = Array.from(R.team.slice(0, R.n)).map((t) =>
        t === 1 ? "defend" : t === 0 ? "attack" : null,
      );
      expect(teams).toEqual(py.teams);
      // leader of the fresh trick is the trick winner
      expect(R.leader).toBe(py.trick_winner);
      expect(R.played).toBe(0);
    }
  });
});
