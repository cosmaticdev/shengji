/**
 * Decision logic for Shengji-Bot value networks, ported from
 * shengji_bot/engine/agent.pyx at the format-5 revision (the network policy
 * path with worlds=0: no look-ahead search) and game.pyx (bid_options,
 * call_ok, bid_rank and the splitmix64 Rng).
 *
 * A decision encodes the position once, scores every candidate with the value
 * network and keeps the best: q_i = goal . out_i in float32, evaluated left to
 * right, and the first index wins ties (_argmax replaces only on a strict >).
 * With probability eps a uniformly random candidate is picked instead — one
 * rnd_unit draw for the gate, then rnd_below(n); eps = 0 is deterministic and
 * consumes no randomness at all.
 *
 * Models with meta.worlds > 0 additionally run the lite look-ahead search of
 * search.ts after the eps gate (the engine's choose_play order), sampling
 * hidden cards with the belief net when the model has one.
 */

import {
  NCARD,
  SMALL_JOKER,
  BIG_JOKER,
  TRUMP,
  MAXD,
  cardPoints,
} from "./rules";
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
import { CHOICES } from "./house";
import { searchLite } from "./search";

// ------------------------------------------------------------- splitmix64 RNG

// BigInt literals would need an ES2020 target, which this project does not
// use, so the uint64 constants are built with BigInt() (as moves.ts does).
const MASK64 = BigInt("0xffffffffffffffff");
const RNG_INC = BigInt("0x9e3779b97f4a7c15");
const RNG_MUL1 = BigInt("0xbf58476d1ce4e5b9");
const RNG_MUL2 = BigInt("0x94d049bb133111eb");
const SHR11 = BigInt(11);
const SHR27 = BigInt(27);
const SHR30 = BigInt(30);
const SHR31 = BigInt(31);
const SHR32 = BigInt(32);
const SEED_MASK = BigInt("0x7fffffffffffffff"); // Player masks seeds to 63 bits
const TWO_POW_53 = 9007199254740992;

/**
 * Port of game.pyx's Rng (splitmix64), with Player's seed masking
 * (agent.pyx: seed & (2**63 - 1)). All arithmetic is uint64 wraparound.
 */
export class Rng {
  private s: bigint;

  constructor(seed: number | bigint) {
    this.s = BigInt(seed) & SEED_MASK;
  }

  /** Port of rnd: advance the state and return the next uint64. */
  rnd(): bigint {
    this.s = (this.s + RNG_INC) & MASK64;
    let z = this.s;
    z = ((z ^ (z >> SHR30)) * RNG_MUL1) & MASK64;
    z = ((z ^ (z >> SHR27)) * RNG_MUL2) & MASK64;
    return (z ^ (z >> SHR31)) & MASK64;
  }

  /** Port of rnd_below: a uniform integer in [0, n). */
  rndBelow(n: number): number {
    return Number(((this.rnd() >> SHR32) * BigInt(n)) >> SHR32);
  }

  /** Port of rnd_unit: a uniform double in [0, 1). */
  rndUnit(): number {
    return Number(this.rnd() >> SHR11) * (1 / TWO_POW_53);
  }
}

// ------------------------------------------------------------------- scoring

/**
 * Port of _value: the goal weights dotted with a net's three heads, in
 * float32 evaluated left to right — ((g0*o0) + (g1*o1)) + (g2*o2), each
 * operation rounded to float32 as the C float arithmetic does. The goal is
 * float32-rounded here because the engine stores it in C floats (agent.pyx
 * rounds it on assignment); out is already float32 (a Float32Array).
 */
export function goalValue(
  goal: [number, number, number],
  out: Float32Array,
): number {
  const t0 = Math.fround(Math.fround(goal[0]) * out[0]);
  const t1 = Math.fround(Math.fround(goal[1]) * out[1]);
  const t2 = Math.fround(Math.fround(goal[2]) * out[2]);
  return Math.fround(Math.fround(t0 + t1) + t2);
}

/** Port of _argmax: the first index of the maximum (strict > keeps ties). */
export function argmax(q: number[]): number {
  let best = 0;
  for (let i = 1; i < q.length; i++) {
    if (q[i] > q[best]) best = i;
  }
  return best;
}

/**
 * The eps gate shared by choose_play and _pick_setup: with probability eps
 * pick a uniform random index (one rnd_unit draw for the gate, then
 * rnd_below(n)); otherwise the argmax. eps = 0 draws no randomness. `eps` is
 * float32-rounded, as the engine stores it in a C float.
 */
function pickIndex(q: number[], eps: number, rng: Rng | undefined): number {
  const e = Math.fround(eps);
  if (e > 0) {
    if (rng === undefined) {
      throw new Error("eps > 0 requires an RNG");
    }
    if (rng.rndUnit() < e) {
      return rng.rndBelow(q.length);
    }
  }
  return argmax(q);
}

// ------------------------------------------------------------------ play decision

export interface ScoredPlays {
  cands: number[][];
  q: number[];
  /**
   * The play network's raw three heads per candidate (agent.pyx's `_play_heads`
   * reads these at a search depth cutoff). Empty when a single candidate
   * short-circuits scoring, as the engine does no net evaluation then.
   */
  heads: Float32Array[];
}

/**
 * Lists candidate plays and scores them with the play network (port of
 * score_plays for a network agent). The state is encoded once and each
 * candidate adds only its own action features, as the engine batches them.
 * `seat` is the seat to act (the engine reads R.turn). A single candidate
 * scores 0 with no encoding or net evaluation, as the engine does.
 */
export function scorePlays(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
): ScoredPlays {
  const tier = model.meta.tier;
  const cands = candidates(R, seat, tier);
  if (cands.length === 1) return { cands, q: [0], heads: [] };
  const C = createContext();
  const state = new Uint8Array(PLAY_STATE);
  encodeState(R, seat, tier, C, state);
  const base = model.play.beginAcc();
  model.play.inputBytes(base, state, 0);
  const q: number[] = [];
  const heads: Float32Array[] = [];
  const action = new Uint8Array(PLAY_ACTION);
  for (const cand of cands) {
    action.fill(0);
    encodePlay(R, seat, C, cand, action);
    const acc = base.slice();
    model.play.inputBytes(acc, action, PLAY_STATE);
    const out = model.play.finishAcc(acc);
    heads.push(out);
    q.push(goalValue(model.meta.goal, out));
  }
  return { cands, q, heads };
}

/**
 * Chooses a play for the seat to act (port of choose_play). Returns the chosen
 * candidate's cards. With eps > 0 a uniform random candidate is picked with
 * probability eps (consuming RNG draws); eps = 0 is deterministic.
 *
 * Models with meta.worlds > 0 run the lite look-ahead search (search.ts's
 * searchLite) after the eps gate, as the engine's choose_play does; models
 * with worlds = 0 keep the network prior alone. `search = false` is the
 * engine's Model.agent(search=False) — the network-only agent with worlds
 * forced to 0 — and exists so network-only ground truth stays reproducible.
 */
export function choosePlay(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
  eps = 0,
  rng?: Rng,
  search = true,
): number[] {
  const { cands, q } = scorePlays(R, model, seat);
  if (cands.length === 1) return cands[0];
  if (search && model.meta.worlds > 0) {
    const e = Math.fround(eps);
    if (e > 0) {
      if (rng === undefined) {
        throw new Error("eps > 0 requires an RNG");
      }
      if (rng.rndUnit() < e) {
        return cands[rng.rndBelow(cands.length)];
      }
    }
    const searchRng = rng ?? new Rng(Math.floor(Math.random() * 2 ** 31));
    return cands[searchLite(R, model, seat, searchRng, cands, q)];
  }
  return cands[pickIndex(q, eps, rng)];
}

// ------------------------------------------------------------- bid decisions

/** game.pyx's bid_rank: the rank whose cards a seat bids with. */
function bidRank(R: RoundView, seat: number): number {
  return R.openSeat ? R.ranks[seat] : R.rank;
}

/** game.pyx's _suit_rank: spades, hearts, clubs, diamonds. */
function suitRank(suit: number): number {
  return suit < 2 ? 3 - suit : suit - 2;
}

/** game.pyx's _joker_minimum: jokers needed for a no-trump bid. */
function jokerMinimum(R: RoundView, rank: number, card: number): number {
  const jokerBids = CHOICES.joker_bids.indexOf(R.H.joker_bids);
  if (jokerBids === 0) return rank === 13 ? 1 : 2;
  if (jokerBids === 3) return MAXD + 1;
  return R.d - (jokerBids === 2 && card === BIG_JOKER ? 1 : 0);
}

/** game.pyx's _outbids: whether a bid by somebody else beats the top bid. */
function outbids(R: RoundView, card: number, count: number): boolean {
  const top = R.bid;
  if (top.seat < 0 || count !== top.count) {
    return top.seat < 0 || count > top.count;
  }
  const bidding = CHOICES.bidding.indexOf(R.H.bidding);
  if (bidding === 2) return false;
  if (card >= SMALL_JOKER || top.card >= SMALL_JOKER) {
    return card >= SMALL_JOKER && card > top.card;
  }
  // Suits rank spades, hearts, clubs, diamonds, and only for pairs or more.
  return (
    bidding === 1 &&
    count > 1 &&
    suitRank(Math.floor(card / 13)) > suitRank(Math.floor(top.card / 13))
  );
}

/**
 * Port of game.pyx's bid_options: the bids this seat may make now, in the
 * engine's order (per card ascending, per count ascending). Reads R.loose;
 * chooseBid forces it off around the call, as choose_bid does.
 */
export function bidOptions(
  R: RoundView,
  seat: number,
): { card: number; count: number }[] {
  const out: { card: number; count: number }[] = [];
  const rank = bidRank(R, seat);
  const top = R.bid;
  const reinforce = CHOICES.reinforce.indexOf(R.H.reinforce);
  if (R.rank === 13 && !R.openSeat) return out; // there is nothing to choose
  for (let i = 0; i < 6; i++) {
    const joker = i >= 4;
    if (!joker && rank === 13) continue;
    const card = joker ? SMALL_JOKER + i - 4 : i * 13 + rank;
    const have = R.hand[seat][card];
    for (let k = 1; k <= have; k++) {
      let ok: boolean;
      if (top.seat === seat && reinforce !== 1) {
        // The leading bidder may only reinforce (unless overturning is on).
        ok = card === top.card && k > top.count;
      } else {
        ok = outbids(R, card, k) && !(joker && k < jokerMinimum(R, rank, card));
        if (reinforce === 2 && top.seat >= 0 && card === R.bade[seat]) {
          // Bots need more cards than before, or two of them could go on forever.
          ok =
            ok ||
            (k === top.count &&
              top.card < SMALL_JOKER &&
              (R.loose || k > R.badeN[seat]));
        }
      }
      if (!ok) continue;
      out.push({ card, count: k });
    }
  }
  return out;
}

/**
 * Chooses a bid (port of choose_bid). Returns null to pass, else
 * {card, count}. Option generation runs with R.loose forced off, so a bot
 * never repeats a bid (two bots could go on forever otherwise).
 */
export function chooseBid(
  R: RoundView,
  model: ShengjiBotModel,
  seat: number,
  eps = 0,
  rng?: Rng,
): { card: number; count: number } | null {
  const opts: Bid[] = [{ seat, card: 0, count: 0 }];
  const loose = R.loose;
  R.loose = false;
  let options: { card: number; count: number }[];
  try {
    options = bidOptions(R, seat);
  } finally {
    R.loose = loose;
  }
  for (const o of options) {
    opts.push({ seat, card: o.card, count: o.count });
  }
  const k = pickSetup(
    model,
    opts.length,
    (i, x) => encodeBid(R, seat, opts[i], x),
    eps,
    rng,
  );
  const chosen = opts[k];
  return chosen.count === 0 ? null : { card: chosen.card, count: chosen.count };
}

// ------------------------------------------------------------ bury decision

/**
 * Chooses a card to bury (port of choose_bury). The options are the burier's
 * cards in ascending order; the burier is the landlord unless the kitty was
 * stolen (the engine reads R.burier, not R.landlord).
 */
export function chooseBury(
  R: RoundView,
  model: ShengjiBotModel,
  eps = 0,
  rng?: Rng,
): number {
  const burier = R.burier;
  const opts: number[] = [];
  for (let c = 0; c < NCARD; c++) {
    if (R.hand[burier][c] > 0) opts.push(c);
  }
  const k = pickSetup(
    model,
    opts.length,
    (i, x) => encodeBury(R, opts[i], x),
    eps,
    rng,
  );
  return opts[k];
}

// ------------------------------------------------------------ call decision

/** Port of game.pyx's call_ok. */
export function callOk(R: RoundView, card: number, skip: number): boolean {
  if (!(card >= 0 && card < NCARD && skip >= 0 && skip < R.d)) return false;
  const friendCards = CHOICES.friend_cards.indexOf(R.H.friend_cards);
  const r = card % 13;
  if (friendCards !== 1 && R.T.es[card] === TRUMP) return false;
  if (friendCards === 2 && (r === 12 || (R.rank === 12 && r === 11))) {
    return false;
  }
  if (
    friendCards === 3 &&
    cardPoints(card) > 0 &&
    !(R.rank === 12 && r === 11)
  ) {
    return false;
  }
  for (let i = 0; i < R.called; i++) {
    if (R.fcard[i] === card && R.fskip[i] === skip) return false;
  }
  return true;
}

/**
 * Chooses a friend call (port of choose_call, rewritten at format 5). Friends
 * are named by the two highest ranks allowed, and by trumps where the house
 * allows: two passes — first over the copies actually in the decks, then over
 * all copies — stopping after the first pass that produced any option. The
 * viewing seat must be the landlord.
 */
export function chooseCall(
  R: RoundView,
  model: ShengjiBotModel,
  eps = 0,
  rng?: Rng,
): { card: number; skip: number } {
  const oc: number[] = [];
  const ok: number[] = [];
  const cards: number[] = [];
  let found = 0;
  const friendCards = CHOICES.friend_cards.indexOf(R.H.friend_cards);
  for (let most = 0; most < 2; most++) {
    for (let r = 12; r >= 0; r--) {
      if (found === 2) break;
      if (r === R.rank) continue;
      const before = cards.length;
      for (let s = 0; s < 4; s++) {
        const c = s * 13 + r;
        // Not copies that nobody can play, unless there is nothing else to name.
        const kmax = most === 1 ? R.d : R.copies[c];
        for (let k = 0; k < kmax; k++) {
          if (callOk(R, c, k)) {
            cards.push(c);
            break;
          }
        }
      }
      if (cards.length > before) found += 1;
    }
    if (friendCards === 1 && most === 0) {
      for (let s = 0; s < 4; s++) {
        if (R.rank < 13) cards.push(s * 13 + R.rank);
      }
      cards.push(SMALL_JOKER);
      cards.push(SMALL_JOKER + 1);
    }
    for (let s = 0; s < cards.length; s++) {
      const c = cards[s];
      const kmax = most === 1 ? R.d : R.copies[c];
      for (let k = 0; k < kmax; k++) {
        if (callOk(R, c, k)) {
          oc.push(c);
          ok.push(k);
        }
      }
    }
    if (oc.length > 0) break;
  }
  const k = pickSetup(
    model,
    oc.length,
    (i, x) => encodeCall(R, oc[i], ok[i], x),
    eps,
    rng,
  );
  return { card: oc[k], skip: ok[k] };
}

// ---------------------------------------------------------------- setup scoring

/**
 * Scores n setup options with the setup network and returns the chosen index
 * (port of _pick_setup for a network agent). n == 1 returns 0 before any net
 * evaluation or RNG draw, as the engine does. `encode` fills option i's
 * SETUP_DIM bytes (the encoders zero the vector first); the eps gate then
 * applies exactly as in choose_play.
 */
function pickSetup(
  model: ShengjiBotModel,
  n: number,
  encode: (i: number, x: Uint8Array) => void,
  eps: number,
  rng?: Rng,
): number {
  if (n === 1) return 0;
  const x = new Uint8Array(SETUP_DIM);
  const q: number[] = [];
  for (let i = 0; i < n; i++) {
    encode(i, x);
    const out = model.setup.forwardBytes(x);
    q.push(goalValue(model.meta.goal, out));
  }
  return pickIndex(q, eps, rng);
}
