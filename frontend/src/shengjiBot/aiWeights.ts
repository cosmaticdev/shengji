/**
 * Browser port of the heuristic AI weights policy from core/src/ai.rs. Custom
 * uploaded weight models run with this policy in the host's browser; the
 * server never executes them.
 *
 * Legality is checked with the byte-exact rules.ts port (isLegalLead /
 * isLegalFollow) instead of the server's mechanics crate.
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
  isLegalLead,
  isLegalFollow,
  Format,
  emptyFormat,
  formatFromPlay,
} from "./rules";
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

/** Enumerates bounded combinations of exactly k cards, lower cards first. */
function cardCombos(cards: number[], k: number, cap: number): number[][] {
  const out: number[][] = [];
  const seen = new Set<string>();
  const current: number[] = [];
  const rec = (start: number, remaining: number): void => {
    if (out.length >= cap) return;
    if (remaining === 0) {
      const key = current.join(",");
      if (!seen.has(key)) {
        seen.add(key);
        out.push(current.slice());
      }
      return;
    }
    for (let i = start; i < cards.length; i++) {
      if (cards.length - i < remaining) break;
      current.push(cards[i]);
      rec(i + 1, remaining - 1);
      current.pop();
      if (out.length >= cap) return;
    }
  };
  rec(0, k);
  return out;
}

/** Bounded lead candidates: singles, tuples, tractors, full-suit dumps. */
function leadCandidates(
  hand: number[],
  T: Trump,
  weights: Required<AiWeights>,
  rand: () => number,
): number[][] {
  const out: number[][] = [];
  const counts = new Map<number, number>();
  for (const c of hand) {
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const distinct = Array.from(counts.keys()).sort((a, b) =>
    compareCards(T, a, b),
  );

  // Singles and repeated tuples.
  for (const card of distinct) {
    const count = counts.get(card)!;
    out.push([card]);
    for (let n = 2; n <= Math.min(count, 4); n++) {
      out.push(Array(n).fill(card));
    }
  }

  // Tractors: consecutive same-effective-suit cards each with count >= 2.
  let i = 0;
  while (i < distinct.length) {
    if (counts.get(distinct[i])! < 2) {
      i += 1;
      continue;
    }
    let j = i;
    while (
      j + 1 < distinct.length &&
      counts.get(distinct[j + 1])! >= 2 &&
      T.es[distinct[j]] === T.es[distinct[j + 1]] &&
      adjacentInTrumpOrder(distinct[j], distinct[j + 1])
    ) {
      j += 1;
    }
    const runLen = j - i + 1;
    if (runLen >= 2) {
      for (let start = i; start <= j; start++) {
        for (let end = start + 1; end <= Math.min(j, start + 3); end++) {
          const tractor: number[] = [];
          for (let k = start; k <= end; k++) {
            tractor.push(distinct[k], distinct[k]);
          }
          out.push(tractor);
        }
      }
    }
    i = j + 1;
  }

  // Full-suit dumps as throw attempts, gated by throw eagerness.
  if (weights.throw_eagerness > 0 && rand() < weights.throw_eagerness) {
    const bySuit = new Map<number, number[]>();
    for (const c of hand) {
      const es = T.es[c];
      if (!bySuit.has(es)) bySuit.set(es, []);
      bySuit.get(es)!.push(c);
    }
    for (const cards of Array.from(bySuit.values())) {
      if (cards.length > 1) {
        out.push(cards);
      }
    }
  }
  return out;
}

function enumerateCombos(
  units: number[][],
  start: number,
  remaining: number,
  current: number[],
  out: number[][],
  cap: number,
): void {
  if (out.length >= cap) return;
  if (remaining === 0) {
    out.push(current.slice());
    return;
  }
  for (let idx = start; idx < units.length; idx++) {
    const unit = units[idx];
    if (unit.length > remaining) continue;
    // Skip duplicate units (same cards) to avoid redundant candidates.
    if (idx > start && units[idx - 1].join(",") === unit.join(",")) continue;
    current.push(...unit);
    enumerateCombos(units, idx + 1, remaining - unit.length, current, out, cap);
    current.length -= unit.length;
    if (out.length >= cap) return;
  }
}

/** Bounded follow candidates: combinations of hand units matching the format. */
function followCandidates(hand: number[], T: Trump, lead: Format): number[][] {
  const target = lead.size;
  if (target === 0) return [];
  const requiredSuit = lead.suit;

  const inSuit: number[] = [];
  const offSuit: number[] = [];
  for (const c of hand) {
    if (T.es[c] === requiredSuit) inSuit.push(c);
    else offSuit.push(c);
  }
  inSuit.sort((a, b) => compareCards(T, a, b));
  offSuit.sort((a, b) => compareCards(T, a, b));

  if (inSuit.length < target) {
    // Must play all in-suit cards plus off-suit filler.
    const needed = target - inSuit.length;
    const out: number[][] = [];
    for (const filler of cardCombos(offSuit, needed, 500)) {
      out.push([...inSuit, ...filler]);
    }
    return out;
  }

  const pool = inSuit;
  const poolCounts = new Map<number, number>();
  for (const c of pool) {
    poolCounts.set(c, (poolCounts.get(c) ?? 0) + 1);
  }
  const distinct = Array.from(poolCounts.keys()).sort((a, b) =>
    compareCards(T, a, b),
  );

  const units: number[][] = [];
  for (const card of distinct) {
    const count = poolCounts.get(card)!;
    units.push([card]);
    for (let n = 2; n <= Math.min(count, target); n++) {
      units.push(Array(n).fill(card));
    }
  }
  // Tractors within the pool.
  let i = 0;
  while (i < distinct.length) {
    if (poolCounts.get(distinct[i])! < 2) {
      i += 1;
      continue;
    }
    let j = i;
    while (
      j + 1 < distinct.length &&
      poolCounts.get(distinct[j + 1])! >= 2 &&
      T.es[distinct[j]] === T.es[distinct[j + 1]] &&
      adjacentInTrumpOrder(distinct[j], distinct[j + 1])
    ) {
      j += 1;
    }
    if (j > i) {
      for (let start = i; start <= j; start++) {
        for (let end = start + 1; end <= Math.min(j, start + 2); end++) {
          const tractor: number[] = [];
          for (let k = start; k <= end; k++) {
            tractor.push(distinct[k], distinct[k]);
          }
          if (tractor.length <= target) {
            units.push(tractor);
          }
        }
      }
    }
    i = j + 1;
  }

  const MAX_CANDIDATES = 400;
  const out: number[][] = [];
  units.sort((a, b) => a.length - b.length || compareCards(T, a[0], b[0]));
  enumerateCombos(units, 0, target, [], out, MAX_CANDIDATES);
  return out;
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
  const chooseCards = (R: RoundView, seat: number): number[] | null => {
    const T = R.T;
    const hand: number[] = [];
    for (let c = 0; c < NCARD; c++) {
      for (let k = 0; k < R.hand[seat][c]; k++) {
        hand.push(c);
      }
    }
    if (hand.length === 0) return null;

    const following = R.played > 0;
    const lead: Format = emptyFormat();
    if (following) {
      formatFromPlay(T, R.plays[R.leader], lead);
    }
    const rawCandidates = following
      ? followCandidates(hand, T, lead)
      : leadCandidates(hand, T, weights, rand);

    const legal: Candidate[] = [];
    for (const cards of rawCandidates) {
      if (cards.length === 0 || cards.length > hand.length) continue;
      const ok = following
        ? isLegalFollow(T, R.hand[seat], lead, cards)
        : isLegalLead(T, R.hand[seat], cards);
      if (ok) {
        legal.push(makeCandidate(cards, T));
      }
    }

    if (legal.length === 0) {
      // Emergency fallback: every single, then every pair, then bounded
      // combinations of the format size.
      const distinct = Array.from(new Set(hand)).sort((a, b) =>
        compareCards(T, a, b),
      );
      for (const card of distinct) {
        const ok = following
          ? isLegalFollow(T, R.hand[seat], lead, [card])
          : isLegalLead(T, R.hand[seat], [card]);
        if (ok) legal.push(makeCandidate([card], T));
      }
      if (legal.length === 0) {
        for (const card of distinct) {
          if (R.hand[seat][card] >= 2) {
            const pair = [card, card];
            const ok = following
              ? isLegalFollow(T, R.hand[seat], lead, pair)
              : isLegalLead(T, R.hand[seat], pair);
            if (ok) legal.push(makeCandidate(pair, T));
          }
        }
      }
      if (legal.length === 0 && following) {
        const sortedHand = hand.slice().sort((a, b) => compareCards(T, a, b));
        for (const combo of cardCombos(sortedHand, lead.size, 5000)) {
          if (isLegalFollow(T, R.hand[seat], lead, combo)) {
            legal.push(makeCandidate(combo, T));
            if (legal.length >= 50) break;
          }
        }
      }
    }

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
