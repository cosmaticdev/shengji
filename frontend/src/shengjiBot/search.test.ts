/**
 * Structural tests for the lite look-ahead search (search.ts) that models
 * with meta.worlds > 0 run in the browser. The search samples hidden cards
 * with a seeded Rng, so these tests assert determinism per seed, legality,
 * budget adherence and the fallback paths — not specific choices (the
 * engine's full-budget search is not reproducible byte-exact in the browser:
 * its net inference differs in last ulps, see net5.test.ts).
 */

import * as path from "path";
import * as fs from "fs";

import { parseNpz } from "./npz";
import { modelFromNpz, ShengjiBotModel } from "./net";
import { roundFromFlatState } from "./round";
import { candidates } from "./moves";
import { Rng, choosePlay, scorePlays, argmax } from "./agent";
import { searchLite, searchBudget, SEARCH_LITE, SEARCH_DEEP } from "./search";
import { loadEngine5 } from "./testutil";

const sortCards = (cards: number[]): number[] =>
  [...cards].sort((a, b) => a - b);
const key = (cards: number[]): string => sortCards(cards).join(",");

async function loadModel(name: string): Promise<ShengjiBotModel> {
  const file = path.join(
    __dirname,
    "..",
    "..",
    "static",
    "models",
    `${name}.npz`,
  );
  return modelFromNpz(await parseNpz(fs.readFileSync(file)));
}

const positions = loadEngine5().filter((p) => p.flat.phase === "play");
const TEST_TIMEOUT = 300000;

describe("lite look-ahead search", () => {
  let level5: ShengjiBotModel;
  let level6: ShengjiBotModel;

  beforeAll(async () => {
    level5 = await loadModel("level5");
    level6 = await loadModel("level6");
  }, TEST_TIMEOUT);

  it("level5/6 carry search budgets and level6 a belief net", () => {
    expect(level5.meta.worlds).toBeGreaterThan(0);
    expect(level6.meta.worlds).toBeGreaterThan(0);
    expect(level5.belief).toBeNull();
    expect(level6.belief).not.toBeNull();
  });

  it("gives belief-net models the deeper budget", () => {
    expect(searchBudget(level5)).toEqual(SEARCH_LITE);
    expect(searchBudget(level6)).toEqual(SEARCH_DEEP);
    expect(SEARCH_DEEP.worlds).toBeGreaterThan(SEARCH_LITE.worlds);
    expect(SEARCH_DEEP.width).toBeGreaterThan(SEARCH_LITE.width);
  });

  it(
    "chooses legal candidates, deterministically per seed, on real positions",
    () => {
      for (const model of [level5, level6]) {
        for (const p of positions.slice(0, 6)) {
          const R = roundFromFlatState(p.flat);
          const seat = R.turn;
          const legal = new Set(candidates(R, seat, model.meta.tier).map(key));
          const a = choosePlay(R, model, seat, 0, new Rng(42));
          const b = choosePlay(R, model, seat, 0, new Rng(42));
          expect(key(a)).toBe(key(b)); // same seed -> same search
          expect(legal.has(key(a))).toBe(true);
          // A different seed may choose differently but stays legal.
          const c = choosePlay(R, model, seat, 0, new Rng(777));
          expect(legal.has(key(c))).toBe(true);
        }
      }
    },
    TEST_TIMEOUT,
  );

  it(
    "keeps the search winner within the top-width prior candidates",
    () => {
      for (const model of [level5, level6]) {
        for (const p of positions.slice(0, 4)) {
          const R = roundFromFlatState(p.flat);
          const seat = R.turn;
          const { cands, q } = scorePlays(R, model, seat);
          if (cands.length <= 1) continue;
          const top = new Set(
            Array.from({ length: cands.length }, (_, i) => i)
              .sort((a, b) => q[b] - q[a])
              .slice(0, searchBudget(model).width),
          );
          const chosen = searchLite(R, model, seat, new Rng(9), cands, q);
          expect(top.has(chosen)).toBe(true);
        }
      }
    },
    TEST_TIMEOUT,
  );

  it("applies the eps gate before searching, as choose_play does", () => {
    const p = positions[0];
    const R = roundFromFlatState(p.flat);
    const seat = R.turn;
    const { cands } = scorePlays(R, level6, seat);
    if (cands.length <= 1) return;
    // eps = 1: the gate always fires, so the choice is the rng's rnd_below
    // pick and no search randomness is consumed.
    const rngA = new Rng(5);
    const rngB = new Rng(5);
    rngA.rndUnit(); // the gate draw
    const expected = cands[rngA.rndBelow(cands.length)];
    const chosen = choosePlay(R, level6, seat, 1, rngB);
    expect(key(chosen)).toBe(key(expected));
    // And the streams have consumed exactly two draws.
    expect(rngB.rnd().toString()).toBe(rngA.rnd().toString());
  });

  it("falls back to the network prior when no world can be dealt", () => {
    const p = positions[0];
    const R = roundFromFlatState(p.flat);
    const seat = R.turn;
    // Exhaust every copy so no unseen card exists, while the kitty still
    // demands cards: every deal attempt fails (the engine's kitty loop finds
    // no placeable card), so the search must fall back to the prior argmax.
    R.copies.fill(0);
    R.ksize = 8;
    R.burier = seat === 0 ? 1 : 0; // me != burier: the kitty is resampled
    const { cands, q } = scorePlays(R, level5, seat);
    if (cands.length <= 1) return;
    const chosen = choosePlay(R, level5, seat, 0, new Rng(3));
    expect(key(chosen)).toBe(key(cands[argmax(q)]));
  });

  it("search=false reproduces the network-only choice", () => {
    for (const model of [level5, level6]) {
      const p = positions[1];
      const R = roundFromFlatState(p.flat);
      const seat = R.turn;
      const { cands, q } = scorePlays(R, model, seat);
      if (cands.length <= 1) continue;
      const netOnly = choosePlay(R, model, seat, 0, undefined, false);
      expect(key(netOnly)).toBe(key(cands[argmax(q)]));
    }
  });
});
