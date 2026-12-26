/**
 * Heuristic policy for custom uploaded weight files (AiWeights). It runs
 * entirely in the host's browser; the server never executes it. Candidate
 * generation is delegated to the byte-exact moves.ts port, so plays stay
 * legal under every house's trick rules; this file only scores them.
 */

import { AiWeights } from "../gen-types";
import { RoundView } from "./round";
import { SlotPolicy } from "./runner";
import {
  Trump,
  NCARD,
  SMALL_JOKER,
  BIG_JOKER,
  TRUMP,
  cardPoints,
} from "./rules";
import { candidates } from "./moves";
import { bidOptions } from "./agent";

/** Total order over cards under a trump declaration (weakest first). */
function compareCards(T: Trump, a: number, b: number): number {
  if (a === b) return 0;
  const ea = T.es[a];
  const eb = T.es[b];
  if (ea !== eb) return ea - eb;
  if (T.pos[a] !== T.pos[b]) return T.pos[a] - T.pos[b];
  return a - b;
}

/** Rough normalized strength of a card in 0..1 under the given trump. */
function cardValue(card: number, T: Trump): number {
  if (card === SMALL_JOKER) return 0.95;
  if (card === BIG_JOKER) return 1.0;
  const n = (card % 13) / 12;
  if (card % 13 === T.rank) {
    // Level cards are high trumps; the trump-suit one is highest.
    return 0.8 + 0.15 * n + (Math.floor(card / 13) === T.suit ? 0.05 : 0);
  }
  if (T.es[card] === TRUMP) {
    return 0.6 + 0.2 * n;
  }
  return 0.5 * n;
}

function adjacentInTrumpOrder(a: number, b: number): boolean {
  // Adjacent numbers, ignoring trump-level rank subtleties; candidate
  // validation filters out anything illegal.
  if (a >= SMALL_JOKER || b >= SMALL_JOKER) return false;
  return (a % 13) + 1 === b % 13;
}

/** Approximate number of trick units in a play (1 for singles, 2+ for throws). */
function countUnits(cards: number[], T: Trump): number {
  const counts = new Map<number, number>();
  for (const c of cards) {
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const sorted = Array.from(counts.keys()).sort((a, b) =>
    compareCards(T, a, b),
  );
  let units = 0;
  let i = 0;
  while (i < sorted.length) {
    const count = counts.get(sorted[i])!;
    if (count >= 2) {
      let j = i;
      while (
        j + 1 < sorted.length &&
        counts.get(sorted[j + 1])! >= 2 &&
        T.es[sorted[j]] === T.es[sorted[j + 1]] &&
        adjacentInTrumpOrder(sorted[j], sorted[j + 1])
      ) {
        j += 1;
      }
      units += 1;
      i = j + 1;
    } else {
      units += 1;
      i += 1;
    }
  }
  return units;
}

interface Candidate {
  cards: number[];
  value: number;
  points: number;
  trumpCards: number;
  units: number;
}

function makeCandidate(cards: number[], T: Trump): Candidate {
  const value =
    cards.length === 0
      ? 0
      : cards.reduce((a, c) => a + cardValue(c, T), 0) / cards.length;
  const points = cards.reduce((a, c) => a + cardPoints(c), 0);
  const trumpCards = cards.filter((c) => T.es[c] === TRUMP).length;
  return { cards, value, points, trumpCards, units: countUnits(cards, T) };
}

function scoreCandidate(
  cand: Candidate,
  weights: Required<AiWeights>,
  following: boolean,
  R: RoundView,
): number {
  let score = 0;
  if (!following) {
    score -= cand.value;
    score -= weights.point_avoidance * cand.points * 0.2;
    score += weights.pair_preference * (cand.cards.length - cand.units) * 0.15;
    score += weights.throw_eagerness * Math.max(cand.units - 1, 0) * 0.3;
    score -= (1 - weights.trump_eagerness) * cand.trumpCards * 0.1;
  } else {
    const cardsLeftAfter = R.n - R.played - 1;
    const lastToPlay = cardsLeftAfter === 0;
    const trickPoints = R.tpts;
    if (lastToPlay && trickPoints > 0) {
      score += cand.value * (1 + 2 * weights.point_greed);
      score += weights.point_greed * cand.points * 0.1;
    } else {
      score -= cand.value;
      score -= weights.point_avoidance * cand.points * 0.2;
    }
    // Prefer not to burn trump when following a plain suit.
    if (R.lead.suit !== TRUMP) {
      score -= (1 - weights.trump_eagerness) * cand.trumpCards * 0.15;
    }
  }
  return score;
}

/** Estimates hand strength in 0..1 from jokers, level cards and pairs. */
function handStrength(R: RoundView, seat: number): number {
  const hand = R.hand[seat];
  let total = 0;
  let strong = 0;
  for (let c = 0; c < NCARD; c++) {
    const count = hand[c];
    if (count === 0) continue;
    total += count;
    const isLevel = c < SMALL_JOKER && c % 13 === R.rank;
    if (c >= SMALL_JOKER || isLevel || count >= 2) {
      strong += count;
    }
  }
  return total === 0 ? 0 : strong / total;
}

/** Picks a bid from valid options, scaled by bid aggression. */
function pickBid(
  validBids: { card: number; count: number }[],
  weights: Required<AiWeights>,
  rand: () => number,
): { card: number; count: number } | null {
  if (validBids.length === 0) return null;
  const maxCount = Math.max(...validBids.map((b) => b.count));
  let top = validBids.filter((b) => b.count === maxCount);
  const nonJoker = top.filter((b) => b.card < SMALL_JOKER);
  if (nonJoker.length > 0) {
    top = nonJoker;
  }
  const chosen =
    top.length === 1 ? top[0] : top[Math.floor(rand() * top.length)];
  const desired = 1 + Math.round((maxCount - 1) * weights.bid_aggression);
  let best: { card: number; count: number } | null = null;
  for (const b of validBids.filter((x) => x.card === chosen.card)) {
    if (
      best === null ||
      Math.abs(b.count - desired) < Math.abs(best.count - desired)
    ) {
      best = b;
    }
  }
  return best;
}

function buryScore(card: number, T: Trump): number {
  let score = cardValue(card, T);
  if (cardPoints(card) > 0) {
    score += 10;
  }
  if (T.es[card] === TRUMP) {
    score += 5;
  }
  return score;
}

/**
 * Creates a heuristic policy from uploaded AiWeights. `rand` defaults to
 * Math.random; inject a seeded PRNG for deterministic tests.
 */
/**
 * Move-generation tier for the heuristic: full public information (all played
 * cards, inferred voids, the burier's kitty), like a human player has.
 */
const AI_WEIGHTS_TIER = 4;

const DEFAULT_WEIGHTS: Required<AiWeights> = {
  randomness: 0.05,
  bid_threshold: 0.5,
  bid_aggression: 0.5,
  point_avoidance: 0.5,
  point_greed: 0.5,
  trump_eagerness: 0.5,
  pair_preference: 0.5,
  throw_eagerness: 0.3,
};

export function aiWeightsPolicy(
  rawWeights: AiWeights,
  rand: () => number = Math.random,
): SlotPolicy {
  // Uploaded files may omit fields; fill them with defaults.
  const weights: Required<AiWeights> = { ...DEFAULT_WEIGHTS, ...rawWeights };
  // Candidate generation is delegated to the byte-exact moves.ts port so the
  // heuristic stays legal under every house's trick rules (bombs, rainbows,
  // protect policies). Tier 4 matches the public information a human player
  // has: all played cards and inferred voids, plus the burier's kitty knowledge.
  const chooseCards = (R: RoundView, seat: number): number[] | null => {
    const T = R.T;
    const following = R.played > 0;
    const legal = candidates(R, seat, AI_WEIGHTS_TIER).map((cards) =>
      makeCandidate(cards, T),
    );
    if (legal.length === 0) return null;
    if (rand() < weights.randomness) {
      return legal[Math.floor(rand() * legal.length)].cards;
    }
    let best = legal[0];
    let bestScore = scoreCandidate(best, weights, following, R);
    for (const cand of legal.slice(1)) {
      const s = scoreCandidate(cand, weights, following, R);
      if (s > bestScore) {
        best = cand;
        bestScore = s;
      }
    }
    return best.cards;
  };

  return {
    choosePlay: (R, seat) => {
      const cards = chooseCards(R, seat);
      if (cards === null) {
        // Should not happen (the server only asks when a legal play exists);
        // fall back to the lowest single card.
        for (let c = 0; c < NCARD; c++) {
          if (R.hand[seat][c] > 0) return [c];
        }
        return [];
      }
      return cards;
    },

    chooseBid: (R, seat) => {
      const options = bidOptions(R, seat);
      if (options.length === 0) return null;
      const strength = handStrength(R, seat);
      const wantsToBid =
        strength >= weights.bid_threshold ||
        rand() < weights.bid_aggression * 0.25;
      if (!wantsToBid) return null;
      return pickBid(options, weights, rand);
    },

    chooseBury: (R) => {
      const landlord = R.landlord;
      let worst = -1;
      let worstScore = Infinity;
      for (let c = 0; c < NCARD; c++) {
        if (R.hand[landlord][c] > 0) {
          const s = buryScore(c, R.T);
          if (s < worstScore) {
            worstScore = s;
            worst = c;
          }
        }
      }
      return worst;
    },

    chooseFriends: (R, remaining) => {
      const landlord = R.landlord;
      const candidates: number[] = [];
      for (let c = 0; c < SMALL_JOKER; c++) {
        if (R.hand[landlord][c] > 0) continue;
        // Default (Unrestricted) friend selection still excludes jokers,
        // level cards and the trump suit.
        if (c % 13 === R.rank) continue;
        if (R.T.suit >= 0 && Math.floor(c / 13) === R.T.suit) continue;
        if (R.T.es[c] === TRUMP) continue;
        candidates.push(c);
      }
      // Shuffle and take the first `remaining`.
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
      }
      return candidates.slice(0, remaining).map((card) => ({
        card,
        skip: R.d > 0 ? Math.floor(rand() * R.d) : 0,
      }));
    },
  };
}
