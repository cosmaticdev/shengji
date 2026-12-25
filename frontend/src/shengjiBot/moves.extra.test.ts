import * as fs from "fs";
import * as path from "path";

import { roundFromFlatState, FlatState } from "./round";
import { candidates } from "./moves";

// Supplementary ground truth generated directly from the Cython engine
// (testdata/gen_moves_extra.py) covering the paths the shipped fixtures do
// not: the follow ladder (binding_req/_meet), cheapest overruff, discard
// fills, trump meets, and tier-dependent lead knowledge.
interface ExtraEntry {
  tag: string;
  flat: FlatState;
  tiers: Record<string, { candidates: number[][] }>;
}

const entries = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "moves_extra_gt.json"),
    "utf-8",
  ),
) as ExtraEntry[];

describe("moves port vs supplementary engine ground truth", () => {
  it("matches candidates for all 709 extra situations at every tier", () => {
    let compared = 0;
    for (const entry of entries) {
      const R = roundFromFlatState(entry.flat);
      const seat = entry.flat.turn;
      for (const tier of ["1", "2", "3", "4", "5"]) {
        const expected = entry.tiers[tier].candidates;
        const actual = candidates(R, seat, Number(tier));
        try {
          expect(actual).toEqual(expected);
        } catch (e) {
          // Re-throw with context for fast debugging.
          const firstDiff = actual.findIndex(
            (c, i) => JSON.stringify(c) !== JSON.stringify(expected[i]),
          );
          throw new Error(
            `${entry.tag} tier ${tier}: mismatch (actual ${actual.length} vs expected ${expected.length}, first diff at ${firstDiff}): ${e}`,
          );
        }
        compared += expected.length;
      }
    }
    console.log(
      `moves extra test: ${compared} candidates compared over ${entries.length} situations`,
    );
  });
});
