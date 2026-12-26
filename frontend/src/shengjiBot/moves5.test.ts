/**
 * Proves the moves.ts port (format 5) byte-exact against the NEW Cython
 * engine's ground-truth candidate lists in testdata/format5_engine.json
 * (dumped by gen_engine5_gt.py).
 *
 * Covers lead and mid-trick positions across house rules (default, protect,
 * throw_win, tractor sizes, bombs, rainbow, jacks, steal, scoring, special
 * decks, larger tables). Equality is exact: candidate order and card order
 * within each play must match.
 */

import { candidates } from "./moves";
import { roundFromFlatState } from "./round";
import { loadEngine5 } from "./testutil";

const TIERS = ["1", "2", "3", "4", "5"];
const TEST_TIMEOUT = 300000;

let totalExpected = 0;
let totalActual = 0;

describe("moves port vs NEW engine ground truth (format 5)", () => {
  const positions = loadEngine5();

  it(
    "matches candidate lists exactly for every position and tier",
    () => {
      const failures: string[] = [];
      for (const pos of positions) {
        const R = roundFromFlatState(pos.flat);
        const seat = pos.flat.turn;
        for (const tier of TIERS) {
          const expected = pos.tiers[tier].candidates;
          const actual = candidates(R, seat, Number(tier));
          totalExpected += expected.length;
          totalActual += actual.length;
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            let firstDiff = -1;
            const n = Math.max(actual.length, expected.length);
            for (let i = 0; i < n; i++) {
              if (JSON.stringify(actual[i]) !== JSON.stringify(expected[i])) {
                firstDiff = i;
                break;
              }
            }
            failures.push(
              `${pos.id} tier=${tier}: expected ${expected.length} actual ${actual.length} firstDiff=${firstDiff}` +
                (firstDiff >= 0
                  ? `\n  expected[${firstDiff}]=${JSON.stringify(expected[firstDiff])}` +
                    `\n  actual[${firstDiff}]=${JSON.stringify(actual[firstDiff])}`
                  : ""),
            );
          }
        }
      }
      if (failures.length) {
        console.log(failures.slice(0, 10).join("\n"));
      }
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  afterAll(() => {
    console.log(
      `moves5.test.ts: ${totalActual} actual vs ${totalExpected} expected candidates ` +
        `across ${positions.length} positions x ${TIERS.length} tiers`,
    );
  });
});
