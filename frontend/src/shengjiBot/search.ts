/**
 * Look-ahead search for Shengji-Bot models with meta.worlds > 0, ported from
 * agent.pyx's search and _play_on at the format-5 revision, running LITE
 * budgets in the browser (SEARCH_LITE / SEARCH_DEEP below). The reference
 * engine's full budgets (level 5: 24 worlds x width 5, each played to the
 * round's end; level 6: 100 worlds x width 8, depth 2, with successive
 * halving) measured 15-30x slower in browser JS than in the AVX-512
 * reference build, projecting roughly 7-18 s per move for level 6 —
 * unplayable. The lite budgets were sized by duelling them against the
 * engine's full search and network-only play (every deal played twice with
 * sides swapped): 6x5 ties full search on level 5, and 24x8 ties it on
 * level 6 at a projected ~2 s/move; see the budget constants below.
 *
 * Deliberate deviations from the engine:
 * - Single stage: the candidate list is not successively halved.
 * - Fixed lite budgets instead of the model's meta worlds/width/depth; the
 *   look-ahead depth is capped at 2 for both levels (level 5's engine depth
 *   of 0 plays every sampled world to the end of the round).
 * - Worlds that fail all 9 deal attempts are skipped; the engine plays on
 *   with its last partial deal.
 */

import { RoundView, cloneRoundView } from "./round";
import { ShengjiBotModel } from "./net";
import { Rng, scorePlays, goalValue, argmax } from "./agent";
import { guessHolders, dealWorld } from "./worlds";
import { applyFullPlay, outcome } from "./fullplay";

export interface SearchBudget {
  worlds: number;
  width: number;
  depth: number;
}

/**
 * The browser search budget for models WITHOUT a belief net (level 5 and
 * custom uploads): 6 sampled worlds x the top 5 candidates, depth 2.
 * Measured in engine duels (every deal played twice with sides swapped):
 * this budget ties the reference engine's full 24x5 search on level 5
 * (+0.07 +/- 0.05 utility/round, within noise) and beats network-only play
 * (+0.19 +/- 0.06).
 */
export const SEARCH_LITE: SearchBudget = { worlds: 6, width: 5, depth: 2 };

/**
 * The budget for models WITH a belief net (level 6): 24 worlds x the top 8
 * candidates, depth 2. The lite 6x5 budget measurably trails the reference
 * engine's full 100x8 search on level 6 (-0.20 +/- 0.04 utility/round over
 * 512 duelled rounds, capturing ~40% of full search's gain over network-only
 * play); 24x8 ties it (+0.08 +/- 0.05) at a projected ~2 s/move in the
 * browser, inside the original 1-3 s target. Width 8 is what closes the gap
 * (12x6 gains nothing over 6x5; 12x8 and 24x8 do).
 */
export const SEARCH_DEEP: SearchBudget = { worlds: 24, width: 8, depth: 2 };

/**
 * The budget a model searches with: SEARCH_DEEP when it has a belief net,
 * SEARCH_LITE otherwise. Belief-net models are the ones whose reference
 * budgets are far beyond browser reach (level 6: 100 worlds x 8), so they
 * get the larger lite budget.
 */
export function searchBudget(model: ShengjiBotModel): SearchBudget {
  return model.belief !== null ? SEARCH_DEEP : SEARCH_LITE;
}

/**
 * Port of agent.pyx's _play_on: play a sampled world forward with the greedy
 * network policy (no search inside the play-out, as the engine's agent copy
 * with worlds=0) until `depth` own choices have passed, then answer with the
 * play network's heads for the chosen candidate (_play_heads); if the round
 * ends first, answer with the round's true outcome. Consumes no randomness:
 * the engine's _argmax ignores its Rng and score_plays draws none at eps=0.
 */
function playOn(
  W: RoundView,
  model: ShengjiBotModel,
  me: number,
  depth: number,
): Float32Array {
  let mine = 0;
  while (W.phase === "play") {
    const { cands, q, heads } = scorePlays(W, model, W.turn);
    const k = argmax(q);
    if (depth > 0 && W.turn === me && cands.length > 1) {
      mine += 1;
      if (mine === depth) return heads[k];
    }
    applyFullPlay(W, cands[k]);
  }
  return new Float32Array(outcome(W, me));
}

/**
 * Port of agent.pyx's search, lite: refine the network's prior over the top
 * `budget.width` candidates by playing each out in `budget.worlds` sampled
 * deals and blending the mean outcome with the prior, as the engine does:
 * q = (deals * value(mean) + 4 * prior) / (deals + 4). Returns the chosen
 * candidate index; ties go to the lowest candidate index, as _argmax does.
 * `cands` and `q` must come from the caller's scorePlays of this position.
 * Falls back to the network prior when every deal attempt failed. `budget`
 * defaults to searchBudget(model).
 */
export function searchLite(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
  rng: Rng,
  cands: number[][],
  q: number[],
  budget?: SearchBudget,
): number {
  const b = budget ?? searchBudget(model);
  const n = cands.length;
  const left = Math.min(b.width, n);
  // Candidate order by prior, descending. Array.prototype.sort is stable, as
  // the engine's _sort_plays insertion sort is.
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (a, b) => q[b] - q[a],
  );
  const top = order.slice(0, left);
  const prior = top.map((i) => q[i]);
  const deals = new Array(left).fill(0);
  const mean = top.map(() => new Float32Array(3));
  const odds = model.belief !== null ? guessHolders(R, model) : null;
  let worlds = 0;
  for (let w = 0; w < b.worlds; w++) {
    let world: RoundView | null = null;
    for (let t = 0; t < 9; t++) {
      world = dealWorld(R, seat, rng, t < 8, odds);
      if (world !== null) break;
    }
    if (world === null) continue;
    worlds += 1;
    for (let k = 0; k < left; k++) {
      const W = cloneRoundView(world);
      applyFullPlay(W, cands[top[k]]);
      const out = playOn(W, model, seat, b.depth);
      deals[k] += 1;
      for (let j = 0; j < 3; j++) {
        mean[k][j] += (out[j] - mean[k][j]) / deals[k];
      }
    }
  }
  if (worlds === 0) return argmax(q);
  const blended = new Array(n).fill(-1e9);
  for (let k = 0; k < left; k++) {
    blended[top[k]] =
      (deals[k] * goalValue(model.meta.goal, mean[k]) + 4 * prior[k]) /
      (deals[k] + 4);
  }
  return argmax(blended);
}
