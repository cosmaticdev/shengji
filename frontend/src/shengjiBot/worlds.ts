/**
 * World sampling — belief-guided dealing of the hidden cards — ported from
 * shengji_bot/engine/agent.pyx at the format-5 revision: _bury_odds,
 * _guess_holders, _deal_world and the attempt loop of Player.sample_deal.
 *
 * With worlds > 0 an agent double-checks its favourite plays by dealing the
 * unseen cards at random in ways that fit everything known about the other
 * hands, playing each deal on, and averaging. A belief network makes the
 * deals more realistic by guessing who holds what from how everyone has
 * played (guessHolders); without one the kitty is filled with _bury_odds'
 * fixed weights (landlords rarely bury trumps and avoid burying points).
 *
 * Byte-exactness notes (vs the Cython engine):
 * - The engine keeps the belief odds in C floats (agent.pyx's
 *   `ctypedef float Odds[NCARD]`), so every store into the odds — the exp()
 *   result, the hn[s] * odds[s][c] products inside the normalization total
 *   (a C int * float multiply, done in float32), and the final /= total —
 *   rounds to float32. guessHolders applies Math.fround at exactly those
 *   points and otherwise keeps float64, so the values are bit-identical to
 *   the engine's floats. dealWorld reads them widened to double, as C does.
 * - In _deal_world's hand loop, `w[s] = cap[s] * odds[s][c]` is likewise a
 *   C int * float multiply: the generated code keeps the product in a float
 *   temporary before widening it into the double w[s], so the product is
 *   Math.fround'ed here too. Every other accumulation (totals, rolls) is
 *   float64 in both, in the same order.
 * - The RNG call sequence is preserved exactly, including the short-circuit
 *   coin flip in the turned-card handling (rnd_below(g, 2) is drawn only
 *   when the burier has room, the kitty has room, and the card is not a
 *   trump) and the rnd_unit draw at the top of every kitty-fill iteration.
 *
 * The belief net itself is not bit-identical between this port and the
 * reference build (the engine accumulates with FMA vectors over
 * half-precision weights; net.ts accumulates sequentially), so guessHolders'
 * odds can differ from the engine's in the last ulps. The ground-truth
 * fixtures therefore carry the engine's own odds for byte-exact deal
 * replays; guessHolders is checked against them within a small tolerance.
 */

import { NCARD, TRUMP, MAXD, cardPoints } from "./rules";
import {
  RoundView,
  cloneRoundView,
  unseenCards,
  PLAY_STATE,
  HOLDERS,
  MEMORY,
} from "./round";
import { ShengjiBotModel } from "./net";
import { createContext, encodeState } from "./features";
import { Rng } from "./agent";

const MAXDECK = NCARD * MAXD;
/** tight[] marker for a card already placed (agent.pyx's DEALT). */
const DEALT = 255;

/**
 * Port of agent.pyx's _bury_odds: how likely the landlord buried card c,
 * relative to chance — 0.02 for a trump, 0.3 for a card with points, else 1.
 */
export function buryOdds(R: RoundView, c: number): number {
  return R.T.es[c] === TRUMP ? 0.02 : cardPoints(c) !== 0 ? 0.3 : 1.0;
}

/**
 * Port of agent.pyx's _guess_holders: belief-net odds of who holds each
 * card, as a Float64Array indexed s * NCARD + c with s in 0..R.n (seat R.n
 * is the kitty). Throws when the model has no belief net, where the engine
 * would not call this at all (sample_deal and search pass NULL odds then).
 *
 * The state is encoded here at R.turn with the model's tier, exactly as
 * Player.sample_deal does before calling _guess_holders; the Context's
 * V.slot (card -> belief slot after relabelling suits) comes from that
 * encoding. Holder k of a card's SLOTS x HOLDERS logits is seat R.n when
 * k == MEMORY (the kitty), else (me + k + 1) % R.n when k + 1 < R.n, else
 * nobody (the logit is skipped). Each odds[s][c] is exp(clamp(z, -8, 8))
 * rounded to float32 as the engine's C float store does, then normalized so
 * that sum over s != me of hn[s] * odds[s][c], plus ksize * odds[R.n][c]
 * when me did not bury the kitty, is 1 — relative to the average holder, so
 * that cards can be compared as well.
 */
export function guessHolders(
  R: RoundView,
  model: ShengjiBotModel,
): Float64Array {
  const belief = model.belief;
  if (belief === null) {
    throw new Error("guessHolders needs a model with a belief net");
  }
  const me = R.turn;
  const n = R.n;
  const C = createContext();
  const state = new Uint8Array(PLAY_STATE);
  encodeState(R, me, model.meta.tier, C, state);
  const acc = belief.beginAcc();
  belief.inputBytes(acc, state, 0);
  const logit = belief.finishAcc(acc);
  const odds = new Float64Array((n + 1) * NCARD);
  for (let c = 0; c < NCARD; c++) {
    const z0 = C.V.slot[c] * HOLDERS;
    for (let s = 0; s <= n; s++) odds[s * NCARD + c] = 1;
    for (let k = 0; k < HOLDERS; k++) {
      const s = k === MEMORY ? n : k + 1 < n ? (me + k + 1) % n : -1;
      if (s < 0) continue;
      const z = logit[z0 + k];
      const clamped = z < -8 ? -8 : z > 8 ? 8 : z;
      // The engine stores exp() into a C float (Odds is float[NCARD]).
      odds[s * NCARD + c] = Math.fround(Math.exp(clamped));
    }
    let total = 0;
    for (let s = 0; s < n; s++) {
      if (s === me) continue;
      // C: hn[s] * odds[s][c] is an int * float multiply, done in float32
      // and then widened into the double total.
      total += Math.fround(R.hn[s] * odds[s * NCARD + c]);
    }
    if (me !== R.burier) {
      total += Math.fround(R.ksize * odds[n * NCARD + c]);
    }
    for (let s = 0; s <= n; s++) {
      // C: float /= double rounds the double quotient back to float32.
      odds[s * NCARD + c] = Math.fround(odds[s * NCARD + c] / total);
    }
  }
  return odds;
}

/**
 * Port of agent.pyx's _deal_world: deal the unseen cards at random into W,
 * which must be a fresh cloneRoundView(R) (the engine's `W[0] = R[0]`; the
 * caller re-clones per attempt, as sample_deal's loop reuses one W that
 * each attempt overwrites). Returns false where the engine returns False,
 * leaving W holding that attempt's partial deal exactly as the engine's W
 * does — sample_deal reads it even when all 9 attempts fail.
 *
 * `odds[s * NCARD + c]` is how much likelier than chance seat s holds card
 * c (guessHolders' output), or null if unknown, in which case hands are
 * filled in proportion to their remaining room and the kitty by buryOdds.
 * Respects hand sizes, shown cards (R.known) and, if strict, suits and
 * pairs that players have run out of (R.voids / R.nopair). Reads nothing
 * hidden: not the other hands, nor the kitty unless `me` buried it. Seat
 * R.n stands for the kitty.
 *
 * The engine's `memset(W.deck, 0, sizeof(W.deck))` has no TS equivalent:
 * RoundView carries no deck array (the play-phase deck is empty), so there
 * is nothing to zero.
 */
export function dealWorldInto(
  W: RoundView,
  R: RoundView,
  me: number,
  rng: Rng,
  strict: boolean,
  odds: Float64Array | null,
): boolean {
  const n0 = R.n;
  const left = new Uint8Array(NCARD);
  const cards = new Uint8Array(MAXDECK);
  const tight = new Uint8Array(MAXDECK);
  const cap = new Array<number>(n0 + 1).fill(0);
  const w = new Array<number>(n0 + 1).fill(0);
  let n = 0;
  let holders = n0;
  let j = 0;
  unseenCards(R, me, 4, left);
  for (let s = 0; s < n0; s++) {
    if (s !== me) {
      W.hand[s].fill(0);
      cap[s] = R.hn[s];
    }
  }
  cap[me] = 0;
  if (me !== R.burier) {
    W.kitty.fill(0);
    cap[n0] = R.ksize;
    holders += 1;
  }
  for (let s = 0; s < n0; s++) {
    if (s === me) continue;
    // Assumes that nobody buried a card shown in a bid; nearly all are trumps.
    for (let c = 0; c < NCARD; c++) {
      const k = Math.min(R.known[s][c], Math.min(left[c], cap[s]));
      W.hand[s][c] += k;
      left[c] -= k;
      cap[s] -= k;
    }
  }
  if (me !== R.burier) {
    // Cards turned up from the kitty are still there or with whoever took it.
    const s = R.burier;
    for (let c = 0; c < NCARD; c++) {
      if (R.turned[c] === 0) continue;
      const cnt = Math.min(left[c], R.turned[c] - R.by[s][c]);
      for (let i = 0; i < cnt; i++) {
        // The coin flip is drawn only when both the burier and the kitty
        // have room and the card is not a trump, as C's || short-circuits.
        if (
          cap[s] !== 0 &&
          (cap[n0] === 0 || R.T.es[c] === TRUMP || rng.rndBelow(2) !== 0)
        ) {
          W.hand[s][c] += 1;
          cap[s] -= 1;
        } else if (cap[n0] !== 0) {
          W.kitty[c] += 1;
          cap[n0] -= 1;
        } else {
          break;
        }
        left[c] -= 1;
      }
    }
  }
  for (let c = 0; c < NCARD; c++) {
    let k = 0;
    for (let s = 0; s < holders; s++) {
      if (s !== me && (s === n0 || R.voids[s][R.T.es[c]] === 0)) k += 1;
    }
    for (let i = 0; i < left[c]; i++) {
      cards[n] = c;
      tight[n] = k;
      n += 1;
    }
  }
  for (let i = n - 1; i > 0; i--) {
    j = rng.rndBelow(i + 1);
    let t = cards[i];
    cards[i] = cards[j];
    cards[j] = t;
    t = tight[i];
    tight[i] = tight[j];
    tight[j] = t;
  }
  // The kitty first. Dealt like another hand it would soak up trumps late in
  // the round, but landlords rarely bury trumps and avoid burying points.
  if (me !== R.burier) {
    for (let i = 0; i < n; i++) {
      if (strict && tight[i] === 1) {
        // nobody else can hold this card
        if (cap[n0] === 0) return false;
        W.kitty[cards[i]] += 1;
        cap[n0] -= 1;
        tight[i] = DEALT;
      }
    }
    while (cap[n0] !== 0) {
      let total = 0;
      for (let i = 0; i < n; i++) {
        if (tight[i] !== DEALT) {
          total +=
            odds !== null ? odds[n0 * NCARD + cards[i]] : buryOdds(R, cards[i]);
        }
      }
      let roll = rng.rndUnit() * total;
      j = -1;
      for (let i = 0; i < n; i++) {
        if (tight[i] === DEALT) continue;
        j = i;
        roll -=
          odds !== null ? odds[n0 * NCARD + cards[i]] : buryOdds(R, cards[i]);
        if (roll < 0) break;
      }
      if (j < 0) return false;
      W.kitty[cards[j]] += 1;
      cap[n0] -= 1;
      tight[j] = DEALT;
    }
  }
  // Then the hands, cards with the fewest possible holders first.
  for (let k = 0; k < n0 + 2; k++) {
    for (let i = 0; i < n; i++) {
      if (tight[i] !== k) continue;
      const c = cards[i];
      const es = R.T.es[c];
      let total = 0;
      for (let s = 0; s < n0; s++) {
        // C: cap[s] * odds[s][c] is an int * float multiply kept in a float
        // temporary before widening into the double w[s].
        w[s] =
          odds !== null ? Math.fround(cap[s] * odds[s * NCARD + c]) : cap[s];
        if (
          strict &&
          (R.voids[s][es] !== 0 ||
            (R.nopair[s][es] !== 0 && W.hand[s][c] !== 0))
        ) {
          w[s] = 0;
        }
        total += w[s];
      }
      if (total <= 0) {
        if (strict) return false;
        continue;
      }
      let roll = rng.rndUnit() * total;
      for (let s = 0; s < n0; s++) {
        if (w[s] <= 0) continue;
        j = s;
        roll -= w[s];
        if (roll < 0) break;
      }
      cap[j] -= 1;
      W.hand[j][c] += 1;
    }
  }
  return true;
}

/**
 * Port of agent.pyx's _deal_world as a self-contained call: clones R, deals
 * into the clone and returns it, or null where the engine returns False
 * (the partial deal is discarded; use dealWorldInto to keep it, as
 * Player.sample_deal's attempt loop does with the engine's reused W).
 */
export function dealWorld(
  R: RoundView,
  me: number,
  rng: Rng,
  strict: boolean,
  odds: Float64Array | null,
): RoundView | null {
  const W = cloneRoundView(R);
  return dealWorldInto(W, R, me, rng, strict, odds) ? W : null;
}
