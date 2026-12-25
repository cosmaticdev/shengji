/**
 * Decision logic for Shengji-Bot value networks, ported from
 * shengji_bot/engine/agent.pyx (network policy without look-ahead search) and
 * game.pyx (bid_options, call_ok).
 *
 * Models with meta.worlds > 0 use search in the reference engine; the browser
 * runtime plays them network-only (the UI warns about this).
 */

import { NCARD, SMALL_JOKER, TRUMP, Trump } from "./rules";
import { RoundView, Bid, PLAY_STATE, PLAY_ACTION, SETUP_DIM } from "./round";
import { ShengjiBotModel } from "./net";
import {
  createContext,
  encodeState,
  encodePlay,
  encodeBid,
  encodeBury,
  encodeCall,
} from "./features";
import { candidates } from "./moves";

/** Dot product of the goal weights with a net's three heads. */
export function goalValue(
  goal: [number, number, number],
  out: Float32Array,
): number {
  return goal[0] * out[0] + goal[1] * out[1] + goal[2] * out[2];
}

export interface ScoredPlays {
  cands: number[][];
  q: number[];
}

/**
 * Lists candidate plays and scores them with the play network (port of
 * score_plays for a network agent). The state is encoded once and each
 * candidate adds only its own action features.
 */
export function scorePlays(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
): ScoredPlays {
  const tier = model.meta.tier;
  const cands = candidates(R, seat, tier);
  if (cands.length === 1) return { cands, q: [0] };
  const C = createContext();
  const state = new Uint8Array(PLAY_STATE);
  encodeState(R, seat, tier, C, state);
  const base = model.play.beginAcc();
  model.play.inputBytes(base, state, 0);
  const q: number[] = [];
  const action = new Uint8Array(PLAY_ACTION);
  for (const cand of cands) {
    action.fill(0);
    encodePlay(R, seat, C, cand, action);
    const acc = base.slice();
    model.play.inputBytes(acc, action, PLAY_STATE);
    const out = model.play.finishAcc(acc);
    q.push(goalValue(model.meta.goal, out));
  }
  return { cands, q };
}

/** Index of the first maximum, as the reference's _argmax does. */
export function argmax(q: number[]): number {
  let best = 0;
  for (let i = 1; i < q.length; i++) {
    if (q[i] > q[best]) best = i;
  }
  return best;
}

/**
 * Chooses a play for the seat to act (port of choose_play without search or
 * exploration). Returns the chosen candidate's cards.
 */
export function choosePlay(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
): number[] {
  const { cands, q } = scorePlays(R, model, seat);
  if (cands.length === 1) return cands[0];
  return cands[argmax(q)];
}

// ------------------------------------------------------------------ setup decisions

/** Port of game.pyx's bid_options: the bids this seat may make now. */
export function bidOptions(
  R: RoundView,
  seat: number,
): { card: number; count: number }[] {
  const out: { card: number; count: number }[] = [];
  const top = R.bid;
  for (let i = 0; i < 6; i++) {
    const joker = i >= 4;
    const card = joker ? SMALL_JOKER + i - 4 : i * 13 + R.rank;
    const have = R.hand[seat][card];
    for (let k = joker ? 2 : 1; k <= have; k++) {
      if (top.seat === seat) {
        // The leading bidder may only reinforce.
        if (card !== top.card || k <= top.count) continue;
      } else if (top.seat >= 0 && k <= top.count) {
        if (k < top.count || !joker || top.card >= card) continue;
      }
      out.push({ card, count: k });
    }
  }
  return out;
}

/**
 * Chooses a bid (port of choose_bid). Returns null to pass, else
 * {card, count}.
 */
export function chooseBid(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
): { card: number; count: number } | null {
  const opts: Bid[] = [{ seat, card: 0, count: 0 }];
  for (const o of bidOptions(R, seat)) {
    opts.push({ seat, card: o.card, count: o.count });
  }
  const k = pickSetup(R, model, opts.length, (i, x) =>
    encodeBid(R, seat, opts[i], x),
  );
  const chosen = opts[k];
  return chosen.count === 0 ? null : { card: chosen.card, count: chosen.count };
}

/**
 * Chooses a card to bury (port of choose_bury). The viewing seat must be the
 * landlord.
 */
export function chooseBury(R: RoundView, model: ShengjiBotModel): number {
  const landlord = R.landlord;
  const opts: number[] = [];
  for (let c = 0; c < NCARD; c++) {
    if (R.hand[landlord][c]) opts.push(c);
  }
  const k = pickSetup(R, model, opts.length, (i, x) =>
    encodeBury(R, opts[i], x),
  );
  return opts[k];
}

/** Port of game.pyx's call_ok. */
export function callOk(R: RoundView, card: number, skip: number): boolean {
  if (card < 0 || card >= SMALL_JOKER || skip < 0 || skip >= R.d) return false;
  if (R.T.es[card] === TRUMP) return false;
  for (let i = 0; i < R.called; i++) {
    if (R.fcard[i] === card && R.fskip[i] === skip) return false;
  }
  return true;
}

/**
 * Chooses a friend call (port of choose_call). Friends are named by one of
 * the two highest plain ranks. The viewing seat must be the landlord.
 */
export function chooseCall(
  R: RoundView,
  model: ShengjiBotModel,
): { card: number; skip: number } {
  const oc: number[] = [];
  const ok: number[] = [];
  let r = 13;
  let found = 0;
  while (found < 2) {
    r -= 1;
    if (r === R.rank) continue;
    found += 1;
    for (let s = 0; s < 4; s++) {
      const c = s * 13 + r;
      for (let k = 0; k < R.d; k++) {
        if (callOk(R, c, k)) {
          oc.push(c);
          ok.push(k);
        }
      }
    }
  }
  const k = pickSetup(R, model, oc.length, (i, x) =>
    encodeCall(R, oc[i], ok[i], x),
  );
  return { card: oc[k], skip: ok[k] };
}

/**
 * Scores n setup options with the setup network and returns the argmax index
 * (port of _pick_setup for a network agent with eps = 0).
 */
function pickSetup(
  R: RoundView,
  model: ShengjiBotModel,
  n: number,
  encode: (i: number, x: Uint8Array) => void,
): number {
  if (n === 1) return 0;
  const x = new Uint8Array(SETUP_DIM);
  const q: number[] = [];
  for (let i = 0; i < n; i++) {
    x.fill(0);
    encode(i, x);
    const out = model.setup.forwardBytes(x);
    q.push(goalValue(model.meta.goal, out));
  }
  return argmax(q);
}

/** Re-exports used by runners. */
export { Trump };
