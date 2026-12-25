/**
 * Proves the moves.ts port byte-exact against the Cython engine's ground-truth
 * candidate lists: every position and tier in ground_truth.json (empty tricks,
 * so these exercise leadMoves) and every mid-trick entry in
 * follow_ground_truth.json (these exercise followMoves, including the ladder,
 * overruff and discard fills). Equality is exact: candidate order and card
 * order within each play must match.
 */

import { candidates } from "./moves";
import { roundFromFlatState } from "./round";
import { loadGroundTruth, flatFromPosition, flatFromFollow } from "./testutil";

const TIERS = ["1", "2", "3", "4", "5"];
const TEST_TIMEOUT = 300000;

let totalExpected = 0;
let totalActual = 0;

/**
 * Compares one candidate list exactly, logging the first difference precisely.
 * Returns true when the lists are identical.
 */
function check(
  label: string,
  actual: number[][],
  expected: number[][],
): boolean {
  totalExpected += expected.length;
  totalActual += actual.length;
  let firstDiff = -1;
  const n = Math.max(actual.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(actual[i]) !== JSON.stringify(expected[i])) {
      firstDiff = i;
      break;
    }
  }
  if (firstDiff < 0 && actual.length === expected.length) return true;
  console.log(`MISMATCH ${label}`);
  console.log(`  lengths: expected=${expected.length} actual=${actual.length}`);
  if (firstDiff >= 0) {
    console.log(`  first differing candidate index=${firstDiff}`);
    console.log(
      `  expected[${firstDiff}]=${JSON.stringify(expected[firstDiff])}`,
    );
    console.log(`  actual[${firstDiff}]=${JSON.stringify(actual[firstDiff])}`);
  }
  return false;
}

describe("moves port vs Cython ground truth", () => {
  const gt = loadGroundTruth();

  afterAll(() => {
    console.log(
      `total candidates compared: ${totalActual} actual vs ${totalExpected} expected ` +
        `across ${gt.positions.length * TIERS.length + gt.follow.length * TIERS.length} cases`,
    );
  });

  it(
    "matches lead-position candidate lists exactly for every position and tier",
    () => {
      const failures: string[] = [];
      for (const pos of gt.positions) {
        const R = roundFromFlatState(flatFromPosition(pos));
        const seat = pos.turn;
        for (const tier of TIERS) {
          const label = `position=${pos.id} tier=${tier}`;
          if (
            !check(
              label,
              candidates(R, seat, Number(tier)),
              pos.tiers[tier].candidates,
            )
          ) {
            failures.push(label);
          }
        }
      }
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "matches mid-trick follow candidate lists exactly for every entry and tier",
    () => {
      const failures: string[] = [];
      for (const entry of gt.follow) {
        const linked = gt.positions.find((p) => p.id === entry.position_id);
        if (!linked)
          throw new Error(`no base position for ${entry.position_id}`);
        const R = roundFromFlatState(flatFromFollow(entry, linked));
        const seat = entry.turn;
        for (const tier of TIERS) {
          const label = `position=${entry.position_id} step=${entry.step} tier=${tier}`;
          if (
            !check(
              label,
              candidates(R, seat, Number(tier)),
              entry.tiers[tier].candidates,
            )
          ) {
            failures.push(label);
          }
        }
      }
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});
