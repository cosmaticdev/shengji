/**
 * Network input features — an exact TypeScript port of
 * shengji_bot/engine/features.pyx (constants and structs from features.pxd)
 * from https://github.com/cosmaticdev/Shengji-Bot, at the format-5 revision.
 *
 * Information is layered by tier, and a tier is a hard limit: blocks above it
 * stay zero in training and in play.
 *
 *     tier 1  own hand, the trick on the table, trump, seats and teams
 *     tier 2  + the score
 *     tier 3  + who has shown out of which suit, and (as burier) the buried cards
 *     tier 4  + card counting: every card not yet accounted for, and who has run
 *             out of pairs in which suit
 *     tier 5  + who played each card, and which cards players have shown but
 *             still hold (for the next five players)
 *
 * Features are bytes in units of 1/ONE so that self-play can store them
 * compactly; the network divides by ONE.
 *
 * The format is strictly additive: the format-3 slices keep their offsets, and
 * the format-4 block ([1352,1484) state, [204,262) action, [433,515) setup) and
 * the format-5 block ([1484,1730) state, [262,270) action, [515,695) setup) are
 * appended after them. Every encoder zero-fills its whole vector first, so any
 * byte not explicitly written stays 0.
 *
 * encode_holders (the belief-network target) is deliberately not ported: the
 * browser never trains the belief network.
 *
 * The Cython code advances a raw uint8_t* between blocks; here an offset
 * variable plays the same role for the format-3 region, while the format-4/5
 * tail blocks are written at their fixed absolute offsets (the engine anchors
 * them with a `last` pointer computed before any advancement).
 */

import {
  Trump,
  Format,
  NCARD,
  NES,
  TRUMP,
  RAINBOW,
  SMALL_JOKER,
  BIG_JOKER,
  MAXI,
  cardPoints,
  suitCounts,
  formatFromPlay,
  beats,
  isBomb,
  beatable,
  emptyFormat,
} from "./rules";
import {
  RoundView,
  ONE,
  SLOTS,
  MEMORY,
  NEAR,
  TABLE,
  FAR,
  PLAY_STATE_3,
  PLAY_STATE_4,
  PLAY_ACTION_3,
  PLAY_ACTION_4,
  SETUP_DIM_3,
  SETUP_DIM_4,
  unseenCards,
  othersVoid,
  attackPoints,
} from "./round";
import { HouseRules, CHOICES, policyFromHouse, friends } from "./house";

export {
  ONE,
  SLOTS,
  MEMORY,
  PLAY_STATE,
  PLAY_ACTION,
  SETUP_DIM,
  HOLDERS,
  BELIEF,
} from "./round";

/** ONE // 8, the accumulation step of the FAR block (integer division). */
const FAR_INC = 12;

/** Suits as one player sees them: trump first, then plain suits longest first. */
export interface View {
  slot: Uint8Array; // NCARD: card id -> slot after relabelling
  suit: Uint8Array; // NES: effective suit -> column
}

/** Per-decision facts shared by all candidate plays. */
export interface Context {
  V: View;
  unseen: Uint8Array; // NCARD
  free_suit: Uint8Array; // NES
}

export function createContext(): Context {
  return {
    V: { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) },
    unseen: new Uint8Array(NCARD),
    free_suit: new Uint8Array(NES),
  };
}

/** Port of _q: num / den as a byte, saturating (C division truncates to zero). */
function q(num: number, den: number): number {
  const v = Math.trunc((num * ONE + Math.floor(den / 2)) / den);
  return v < 0 ? 0 : v > 250 ? 250 : v;
}

/** Port of _flag. */
function flag(b: boolean): number {
  return b ? ONE : 0;
}

/** Port of _make_view (insertion sort on order[] uses len[], trump suit = 1000). */
function makeView(T: Trump, hand: Uint8Array, V: View): void {
  const len = [0, 0, 0, 0];
  const order = [0, 1, 2, 3];
  const col = [0, 0, 0, 0];
  for (let s = 0; s < 4; s++) {
    let l = 0;
    for (let r = 0; r < 13; r++) {
      if (r !== T.rank) l += hand[s * 13 + r];
    }
    if (s === T.suit) l = 1000;
    len[s] = l;
  }
  for (let i = 1; i < 4; i++) {
    let j = i;
    while (j > 0 && len[order[j - 1]] < len[order[j]]) {
      const t = order[j - 1];
      order[j - 1] = order[j];
      order[j] = t;
      j -= 1;
    }
  }
  for (let i = 0; i < 4; i++) col[order[i]] = i;
  for (let c = 0; c < SMALL_JOKER; c++) {
    const s = col[Math.floor(c / 13)];
    V.slot[c] = c % 13 === T.rank ? 52 + s : s * 13 + (c % 13);
  }
  V.slot[SMALL_JOKER] = 56;
  V.slot[SMALL_JOKER + 1] = 57;
  V.suit[TRUMP] = 0;
  for (let s = 0; s < 4; s++) {
    // With a trump suit, plain suits are columns 1..3; without one, 1..4.
    V.suit[s] = col[s] + (T.suit < 0 ? 1 : 0);
  }
}

/** Port of _thermo: planes one-hot-style layers (at least 1, 2, 3 copies). */
function thermo(
  V: View,
  counts: Uint8Array,
  planes: number,
  x: Uint8Array,
  off: number,
): void {
  for (let c = 0; c < NCARD; c++) {
    const m = Math.min(planes, counts[c]);
    for (let k = 0; k < m; k++) {
      x[off + k * SLOTS + V.slot[c]] = ONE;
    }
  }
}

/** Port of _fourth: a binary flag for cards held four or more times. */
function fourth(V: View, counts: Uint8Array, x: Uint8Array, off: number): void {
  for (let c = 0; c < NCARD; c++) {
    if (counts[c] > 3) x[off + V.slot[c]] = ONE;
  }
}

/** Port of _beyond: copies after the fourth. */
function beyond(V: View, counts: Uint8Array, x: Uint8Array, off: number): void {
  for (let c = 0; c < NCARD; c++) {
    if (counts[c] > 4) x[off + V.slot[c]] = q(counts[c] - 4, 4);
  }
}

/** Port of _missing: copies that were taken out of the decks. */
function missing(R: RoundView, V: View, x: Uint8Array, off: number): void {
  if (R.ncards === NCARD * R.d) return;
  for (let c = 0; c < NCARD; c++) {
    if (R.copies[c] < R.d) x[off + V.slot[c]] = q(R.d - R.copies[c], R.d);
  }
}

/** Port of _plane. */
function plane(V: View, cards: number[], x: Uint8Array, off: number): void {
  for (let i = 0; i < cards.length; i++) {
    const s = V.slot[cards[i]];
    x[off + s] = Math.min(250, x[off + s] + ONE / 2);
  }
}

/** Port of _relation: 0 teammate/self, 1 opponent, 2 unknown. */
function relation(R: RoundView, me: number, s: number): number {
  if (s === me) return 0;
  if (R.team[me] < 0 || R.team[s] < 0) return 2;
  return R.team[s] !== R.team[me] ? 1 : 0;
}

/** Port of _holds_up: whether the cards still out can beat no part of these units. */
function holdsUp(T: Trump, unseen: Uint8Array, f: Format): boolean {
  return beatable(T, unseen, f) < 0;
}

// ------------------------------------------------- house-rule choice indices
// The engine's House stores these as CHOICES indices; HouseRules holds strings.

function biddingIdx(H: HouseRules): number {
  return CHOICES.bidding.indexOf(H.bidding);
}
function jokerBidsIdx(H: HouseRules): number {
  return CHOICES.joker_bids.indexOf(H.joker_bids);
}
function reinforceIdx(H: HouseRules): number {
  return CHOICES.reinforce.indexOf(H.reinforce);
}
function kittyBidIdx(H: HouseRules): number {
  return CHOICES.kitty_bid.indexOf(H.kitty_bid);
}
function friendCardsIdx(H: HouseRules): number {
  return CHOICES.friend_cards.indexOf(H.friend_cards);
}

/**
 * Port of _house: the house rules that matter once trumps are known (10 bytes).
 * Writes at x[off..off+10).
 */
function houseBlock(R: RoundView, x: Uint8Array, off: number): void {
  const H = R.H;
  const named = H.friends !== 0 ? H.friends : friends(R.n);
  x[off] = R.ff ? q(named, 2) : 0;
  x[off + 1] = q(R.ksize, 10);
  x[off + 2] = flag(H.power);
  x[off + 3] = flag(H.throw_penalty);
  x[off + 4] = flag(H.bonus && R.ff);
  x[off + 5] = flag(H.uncapped);
  x[off + 6] = flag(H.single_join && R.ff);
  x[off + 7] = flag(friendCardsIdx(H) === 1 && R.ff);
  x[off + 8] = flag(R.rank === 13);
  x[off + 9] = flag(H.first_bidder);
}

/**
 * Port of _table: unusual tables and rules, as differences from the usual
 * (TABLE = 56 bytes). Writes at x[off..off+42); indices 42..55 are left to the
 * caller (encode_state writes the rainbow-lead and bomb-winner flags there).
 *
 * Note: the engine's House stores turnover/deadzone relative to their defaults
 * (2 and 1); HouseRules holds absolute values, so they are differenced here.
 */
function tableBlock(
  R: RoundView,
  seat: number,
  x: Uint8Array,
  off: number,
): void {
  const H = R.H;
  const P = policyFromHouse(H);
  const named = H.friends !== 0 ? H.friends : friends(R.n);
  const usual = 20 * R.d;
  if (R.n > 8) {
    x[off] = ONE;
    x[off + 1] = q(R.n - 8, 4);
  }
  x[off + 2] = flag(R.d === 1);
  if (R.d > 4) {
    x[off + 3] = ONE;
    x[off + 4] = q(R.d - 4, 4);
  }
  if (R.ff && named > 3) {
    x[off + 5] = q(named - 3, 4);
  }
  x[off + 6] = flag(R.ksize === 0);
  if (R.ksize > 20) {
    x[off + 7] = q(R.ksize - 20, 10);
  }
  if (P.protect) x[off + 7 + P.protect] = ONE; // 8-11
  if (P.throw_win) x[off + 11 + P.throw_win] = ONE; // 12, 13
  if (P.width) {
    x[off + 14] = q(P.width, 2);
    x[off + 15] = flag(P.width < 0);
  }
  if (P.length) {
    x[off + 16] = q(P.length, 2);
    x[off + 17] = flag(P.length < 0);
  }
  if (P.bombs) x[off + 17 + P.bombs] = ONE; // 18, 19
  if (P.rainbow) {
    x[off + 20] = ONE;
    x[off + 21] = q(P.rainbow - 4, 4);
  }
  if (H.jacks) {
    x[off + 22] = ONE;
    x[off + 23] = flag(R.rank === 9);
  }
  if (H.steal) {
    x[off + 24] = ONE;
    x[off + 25] = flag(R.burier !== R.landlord);
    x[off + 26] = flag(R.burier === seat && seat !== R.landlord);
    x[off + 27] = flag(
      R.burier !== R.landlord && !R.ff && (R.burier - R.landlord) % 2 === 0,
    );
  }
  if (R.S.step !== usual) {
    x[off + 28] = q(R.S.step - usual, usual);
    x[off + 29] = q(usual - R.S.step, usual);
    x[off + 30] = q(R.S.need, Math.max(1, R.total));
  }
  const turnoverRel = H.turnover - 2; // engine stores it relative to the default
  if (turnoverRel) {
    x[off + 31] = q(turnoverRel, 2);
    x[off + 32] = flag(turnoverRel < 0);
  }
  const deadzoneRel = H.deadzone - 1;
  if (deadzoneRel) {
    x[off + 33] = q(deadzoneRel, 2);
    x[off + 34] = flag(deadzoneRel < 0);
  }
  x[off + 35] = flag(R.S.even !== 0);
  if (R.copies[SMALL_JOKER] < R.d || R.copies[BIG_JOKER] < R.d) {
    x[off + 36] = q(R.copies[SMALL_JOKER], R.d);
    x[off + 37] = q(R.copies[BIG_JOKER], R.d);
    x[off + 38] = ONE;
  }
  if (H.lowest.length > 0) {
    x[off + 39] = ONE;
    x[off + 40] = q(NCARD * R.d - R.ncards, NCARD);
    x[off + 41] = q(100 * R.d - R.total, 100);
  }
}

/**
 * Port of encode_state. Fills C.V / C.unseen / C.free_suit as side effects and
 * writes PLAY_STATE bytes into x (which is zeroed here, as the Cython memsets).
 */
export function encodeState(
  R: RoundView,
  seat: number,
  tier: number,
  C: Context,
  x: Uint8Array,
): void {
  const T = R.T;
  const V = C.V;
  const cnt = new Int8Array(MAXI);
  const rel = [0, 0, 0];
  const need = R.S.need;
  let i = 0;
  let s = 0;
  let k = 0;
  let es = 0;
  let v = 0;
  x.fill(0);
  let o = 0;
  makeView(T, R.hand[seat], V);
  unseenCards(R, seat, tier, C.unseen);
  for (es = 0; es < NES; es++) {
    C.free_suit[es] = othersVoid(R, seat, tier, es) ? 1 : 0;
  }

  // -- tier 1: hand, table, trump, seats --
  thermo(V, R.hand[seat], 3, x, o);
  o += 3 * SLOTS;
  if (R.played) {
    plane(V, R.plays[R.leader], x, o);
    plane(V, R.plays[R.winner], x, o + SLOTS);
  }
  o += 2 * SLOTS;
  x[o + T.rank] = ONE;
  x[o + 13] = flag(T.suit < 0);
  if (R.n <= NEAR) x[o + 14 + R.n - 4] = ONE;
  if (2 <= R.d && R.d <= 4) x[o + 19 + R.d - 2] = ONE;
  x[o + 22] = flag(R.ff);
  x[o + 23] = flag(seat === R.landlord);
  x[o + 24] = flag(R.team[seat] === 1);
  x[o + 25] = flag(R.team[seat] === 0);
  x[o + 26] = flag(R.team[seat] < 0);
  x[o + 27] = flag(R.played === 0);
  x[o + 28] = flag(R.played === R.n - 1);
  x[o + 29] = q(R.played, R.n);
  x[o + 30] = q(R.hn[seat], 25);
  o += 31;
  if (R.played) {
    x[o + relation(R, seat, R.winner)] = ONE;
    rel[0] = 0;
    rel[1] = 0;
    rel[2] = 0;
    for (k = R.played + 1; k < R.n; k++) {
      rel[relation(R, seat, (R.leader + k) % R.n)] += 1;
    }
    for (k = 0; k < 3; k++) x[o + 3 + k] = q(rel[k], 4);
    x[o + 6] = q(R.tpts, 40);
    x[o + 7] = flag(R.tpts > 0);
    x[o + 8] = q(R.lead.size, 5);
    x[o + 9] = q(R.lead.nu, 4);
    for (i = 0; i < R.lead.nu; i++) {
      x[o + 10] = Math.max(x[o + 10], q(R.lead.u[i].w, 2));
      x[o + 11] = Math.max(x[o + 11], q(R.lead.u[i].len, 3));
    }
    if (R.lead.suit === RAINBOW) {
      // Rainbow lead in progress: table-block byte 42 (absolute 1526), written
      // from the trick block while the engine's `last` still anchors at 1352.
      x[PLAY_STATE_4 + 42] = ONE;
      x[o + 18] = q(R.win.u[0].c[0], 12);
    } else {
      x[o + 12 + V.suit[R.lead.suit]] = ONE;
      x[o + 17] = flag(R.win.suit === TRUMP);
      x[o + 18] = q(T.pos[R.win.u[R.win.nu - 1].c[0]], 12);
    }
    if (
      T.P.bombs &&
      R.win.nu === 1 &&
      R.win.u[0].len === 1 &&
      R.win.u[0].w >= 4
    ) {
      // Current trick winner is a bomb: table-block byte 43 (absolute 1527).
      x[PLAY_STATE_4 + 43] = ONE;
    }
  }
  o += 19;
  for (es = 0; es < NES; es++) {
    v = suitCounts(T, R.hand[seat], es, cnt);
    x[o + V.suit[es]] = q(v, 10);
    x[o + 5 + V.suit[es]] = flag(v === 0);
  }
  v = 0;
  for (i = 0; i < NCARD; i++) v += R.hand[seat][i] * cardPoints(i);
  x[o + 10] = q(v, 60);
  o += 11;
  for (k = 1; k < Math.min(R.n, NEAR); k++) {
    // who sits where (only the next NEAR-1 seats are encoded one by one)
    s = (seat + k) % R.n;
    x[o + (k - 1) * 3 + relation(R, seat, s)] = ONE;
    x[o + 21 + k - 1] = flag(s === R.landlord);
  }
  o += 28;
  if (R.ff) {
    let openCalls = 0;
    for (i = 0; i < R.nf; i++) {
      if (R.fseat[i] < 0) {
        openCalls += 1;
        x[o + V.slot[R.fcard[i]]] = q(R.fskip[i] + 1, 2);
        if (R.hand[seat][R.fcard[i]]) {
          x[o + SLOTS] = ONE;
          x[o + SLOTS + 1] = flag(R.fskip[i] === 0);
        }
      }
    }
    x[o + SLOTS + 2] = q(openCalls, 2);
  }
  o += SLOTS + 3;

  // -- tier 2: the score --
  if (tier >= 2) {
    let own = 0;
    let others = 0;
    let hidden = 0;
    for (s = 0; s < R.n; s++) {
      k = relation(R, seat, s);
      if (s === seat || k === 0) own += R.pts[s];
      else if (k === 1) others += R.pts[s];
      else hidden += R.pts[s];
    }
    v = attackPoints(R);
    x[o] = q(v, need);
    x[o + 1] = q(own, need);
    x[o + 2] = q(others, need);
    x[o + 3] = q(hidden, need);
    for (i = 0; i < 10; i++) {
      // each level boundary, and halfway to it
      let line: number;
      if (i <= 4) {
        line = Math.floor((need * i) / 4);
      } else if (i <= 6) {
        line = need + Math.floor(((R.S.free - need) * (i - 4)) / 2);
      } else {
        line = R.S.free + Math.floor((R.S.step * (i - 6)) / 2);
      }
      x[o + 4 + i] = flag(v >= line && v > 0);
    }
  }
  o += 14;

  // -- tier 3: remembered voids and the burier's own kitty --
  if (tier >= 3) {
    for (k = 1; k < Math.min(R.n, NEAR); k++) {
      s = (seat + k) % R.n;
      for (es = 0; es < NES; es++) {
        x[o + (k - 1) * NES + V.suit[es]] = flag(R.voids[s][es] !== 0);
      }
    }
    if (seat === R.burier) {
      for (i = 0; i < NCARD; i++) {
        x[o + 7 * NES + V.slot[i]] = q(R.kitty[i], 2);
      }
    }
  }
  o += 7 * NES + SLOTS;

  // -- tier 4: card counting --
  if (tier >= 4) {
    thermo(V, C.unseen, 3, x, o);
    o += 3 * SLOTS;
    for (k = 1; k < Math.min(R.n, NEAR); k++) {
      s = (seat + k) % R.n;
      for (es = 0; es < NES; es++) {
        x[o + (k - 1) * NES + V.suit[es]] = flag(R.nopair[s][es] !== 0);
      }
    }
    o += 7 * NES;
    for (es = 0; es < NES; es++) {
      v = suitCounts(T, C.unseen, es, cnt);
      x[o + V.suit[es]] = q(v, 12);
      x[o + NES + V.suit[es]] = flag(v === 0);
      k = 0;
      v = 0;
      for (i = T.n[es] - 1; i >= 0; i--) {
        // Own cards that nothing outstanding beats.
        if (k === 0) v += R.hand[seat][T.order[es][i]];
        k += cnt[i];
      }
      x[o + 2 * NES + V.suit[es]] = q(v, 3);
    }
    v = 0;
    for (i = 0; i < NCARD; i++) v += C.unseen[i] * cardPoints(i);
    x[o + 3 * NES] = q(v, 50 * R.d);
  }
  o += 3 * NES + 1;

  // -- tier 5: who played what --
  if (tier >= 5) {
    for (k = 1; k < Math.min(R.n, MEMORY + 1); k++) {
      s = (seat + k) % R.n;
      for (i = 0; i < NCARD; i++) {
        if (R.by[s][i]) x[o + V.slot[i]] = q(R.by[s][i], 2);
        if (R.known[s][i]) x[o + SLOTS + V.slot[i]] = q(R.known[s][i], 2);
      }
      o += 2 * SLOTS;
    }
  }

  // -- format-4 block: house rules and fourth copies (fixed offsets) --
  houseBlock(R, x, PLAY_STATE_3); // [1352,1362)
  fourth(V, R.hand[seat], x, PLAY_STATE_3 + 16); // [1368,1426)
  if (tier >= 4) {
    fourth(V, C.unseen, x, PLAY_STATE_3 + 16 + SLOTS); // [1426,1484)
  }

  // -- format-5 region: unusual tables, rules and decks (fixed offsets) --
  tableBlock(R, seat, x, PLAY_STATE_4); // [1484,1540)
  const farOff = PLAY_STATE_4 + TABLE; // [1540,1556)
  if (R.n > NEAR) {
    for (k = NEAR; k < R.n; k++) {
      s = (seat + k) % R.n;
      i = relation(R, seat, s);
      x[farOff + i] = q(k - NEAR + 1, 4); // how far away the last one sits
      x[farOff + 3] = Math.max(x[farOff + 3], flag(s === R.landlord));
      for (es = 0; es < NES; es++) {
        if (tier >= 3 && R.voids[s][es]) x[farOff + 4 + V.suit[es]] += FAR_INC;
        if (tier >= 4 && R.nopair[s][es]) x[farOff + 9 + V.suit[es]] += FAR_INC;
      }
    }
  }
  const tailOff = PLAY_STATE_4 + TABLE + FAR; // 1556
  if (R.d > 4) {
    beyond(V, R.hand[seat], x, tailOff); // [1556,1614)
    if (tier >= 4) {
      beyond(V, C.unseen, x, tailOff + SLOTS); // [1614,1672)
    }
  }
  missing(R, V, x, tailOff + 2 * SLOTS); // [1672,1730)
}

/**
 * Port of encode_play. Uses C.V / C.unseen / C.free_suit previously filled by
 * encodeState; writes PLAY_ACTION bytes into x (zeroed here, as the Cython
 * memsets).
 */
export function encodePlay(
  R: RoundView,
  seat: number,
  C: Context,
  cards: number[],
  x: Uint8Array,
): void {
  const T = R.T;
  const counts = new Uint8Array(NCARD);
  const used = new Uint8Array(NES);
  const cnt = new Int8Array(MAXI);
  let pts = 0;
  let trumps = 0;
  let suits = 0;
  let split = 0;
  let emptied = 0;
  let big = 0;
  let wide = 0;
  let long_ = 0;
  let win = false;
  const f = emptyFormat();
  const out = emptyFormat();
  x.fill(0);
  const n = cards.length;
  for (let i = 0; i < n; i++) {
    const c = cards[i];
    counts[c] += 1;
    used[T.es[c]] += 1;
    pts += cardPoints(c);
    big = Math.max(big, T.pos[c]);
    if (T.es[c] === TRUMP) trumps += 1;
  }
  thermo(C.V, counts, 3, x, 0); // [0,174)
  fourth(C.V, counts, x, PLAY_ACTION_3); // [204,262)
  let o = 3 * SLOTS; // 174
  for (let c = 0; c < NCARD; c++) {
    // Breaking up a pair (or more) that stays partly in hand.
    if (counts[c] && R.hand[seat][c] > 1 && counts[c] < R.hand[seat][c]) {
      split += 1;
    }
  }
  for (let es = 0; es < NES; es++) {
    if (used[es]) {
      suits += 1;
      x[o + C.V.suit[es]] = q(used[es], 4);
      const left = suitCounts(T, R.hand[seat], es, cnt) - used[es];
      x[o + 5 + C.V.suit[es]] = q(left, 10);
      if (left === 0) emptied += 1;
    }
  }
  o += 10; // 184
  x[o] = q(n, 5);
  x[o + 1] = q(pts, 20);
  x[o + 2] = flag(pts > 0);
  x[o + 3] = flag(suits > 1);
  x[o + 4] = q(split, 2);
  x[o + 5] = q(emptied, 2);
  x[o + 6] = q(trumps, 4);
  x[o + 7] = q(big, 12);
  if (R.played === 0) {
    formatFromPlay(T, cards, f);
    for (let i = 0; i < f.nu; i++) {
      wide = Math.max(wide, f.u[i].w);
      long_ = Math.max(long_, f.u[i].len);
    }
    const safe =
      (f.suit !== RAINBOW && C.free_suit[f.suit] !== 0) ||
      holdsUp(T, C.unseen, f);
    x[o + 8] = flag(safe);
    x[o + 9] = flag(f.nu > 1);
    x[o + 10] = flag(f.nu > 1 && !safe);
    x[o + 11] = q(wide, 2);
    x[o + 12] = q(long_, 3);
    x[o + 13] = flag(f.suit === TRUMP);
  } else {
    win = beats(T, R.lead, R.win, cards, out);
    x[o + 14] = flag(win);
    x[o + 15] = flag(win && T.es[cards[0]] === TRUMP && R.lead.suit !== TRUMP);
    x[o + 16] = flag(win && R.played === R.n - 1);
    // Points moving towards or away from this player's side.
    const rel = relation(R, seat, R.winner);
    x[o + 17] = win || rel === 0 ? q(pts, 20) : 0;
    x[o + 18] = !win && rel === 1 ? q(pts, 20) : 0;
    if (win) {
      x[o + 19] = flag(holdsUp(T, C.unseen, out));
    }
  }
  // -- format-5 extra block [262,270) --
  const extra = PLAY_ACTION_4; // 262
  if (T.P.bombs && isBomb(T, cards)) {
    x[extra] = ONE;
    x[extra + 1] = flag(R.played > 0 && win);
  }
  // f.suit is only read when leading (the engine's `and` short-circuits).
  x[extra + 2] = flag(R.played === 0 && f.suit === RAINBOW);
  if (R.d > 4) {
    for (let c = 0; c < NCARD; c++) {
      if (counts[c] > 4) {
        x[extra + 3] = Math.max(x[extra + 3], q(counts[c] - 4, 4));
      }
    }
    if (n > 12) {
      x[extra + 4] = q(n - 12, 12);
    }
  }
  if (
    R.H.jacks &&
    R.rank === 9 &&
    n === 1 &&
    cards[0] < SMALL_JOKER &&
    cards[0] % 13 === 9
  ) {
    x[extra + 5] = ONE;
    x[extra + 6] = flag(R.hn[seat] === 1);
  }
  // extra[7] (absolute 269) is never written.
}

// ------------------------------------------- bidding, kitty, friends (setup phase)

/**
 * Port of _encode_setup: hand under trump T, the table, and the format-4/5 tail
 * blocks. Writes the head at x[0..225) and the tail at fixed absolute offsets
 * ([433,695)). The per-encoder action bytes are written by the callers.
 */
function encodeSetup(
  R: RoundView,
  seat: number,
  T: Trump,
  V: View,
  x: Uint8Array,
): void {
  const cnt = new Int8Array(MAXI);
  const H = R.H;
  // -- format-4 block [433,515) --
  const last = SETUP_DIM_3; // 433
  houseBlock(R, x, last); // [433,443)
  x[last + 10] = flag(biddingIdx(H) === 1);
  x[last + 11] = flag(biddingIdx(H) === 2);
  x[last + 12] = flag(jokerBidsIdx(H) === 1);
  x[last + 13] = flag(jokerBidsIdx(H) === 2);
  x[last + 14] = flag(jokerBidsIdx(H) === 3);
  x[last + 15] = flag(reinforceIdx(H) === 1);
  x[last + 16] = flag(reinforceIdx(H) === 2);
  x[last + 17] = flag(kittyBidIdx(H) === 1);
  x[last + 18] = flag(friendCardsIdx(H) === 2 && R.ff);
  x[last + 19] = flag(friendCardsIdx(H) === 3 && R.ff);
  // [453,457) always 0
  fourth(V, R.hand[seat], x, last + 24); // [457,515)
  // -- format-5 region [515,695) --
  const last5 = SETUP_DIM_4; // 515
  tableBlock(R, seat, x, last5); // [515,571)
  x[last5 + TABLE] = flag(R.phase === "steal"); // 571
  x[last5 + TABLE + 1] = flag(R.phase === "bury" && seat !== R.landlord); // 572
  // 573 is written only by encodeCall; [574,579) always 0
  if (R.d > 4) {
    beyond(V, R.hand[seat], x, last5 + TABLE + 8); // [579,637)
  }
  missing(R, V, x, last5 + TABLE + 8 + SLOTS); // [637,695)
  // -- head block [0,225) --
  let o = 0;
  thermo(V, R.hand[seat], 3, x, o);
  o += 3 * SLOTS; // 174
  x[o + T.rank] = ONE;
  x[o + 13] = flag(T.suit < 0);
  if (R.n <= NEAR) x[o + 14 + R.n - 4] = ONE;
  if (2 <= R.d && R.d <= 4) x[o + 19 + R.d - 2] = ONE;
  x[o + 22] = flag(R.ff);
  x[o + 23] = q(R.hn[seat], 25);
  x[o + 24] = flag(R.phase === "draw");
  x[o + 25] = flag(R.phase === "bury");
  x[o + 26] = flag(R.phase === "call");
  x[o + 27] = flag(R.openSeat);
  x[o + 28] = flag(seat === R.landlord);
  x[o + 29] = flag(
    R.landlord >= 0 &&
      seat !== R.landlord &&
      !R.ff &&
      (seat - R.landlord) % 2 === 0,
  );
  o += 30; // 204
  for (let es = 0; es < NES; es++) {
    const v = suitCounts(T, R.hand[seat], es, cnt);
    let pairs = 0;
    let runs = 0;
    for (let i = 0; i < T.n[es]; i++) {
      if (cnt[i] > 1) {
        pairs += 1;
        if (T.nsucc[es][i] && cnt[T.succ[es][i][0]] > 1) runs += 1;
      }
    }
    x[o + V.suit[es]] = q(v, 10);
    x[o + NES + V.suit[es]] = q(pairs, 4);
    x[o + 2 * NES + V.suit[es]] = q(runs, 2);
    x[o + 3 * NES + V.suit[es]] = flag(v === 0);
  }
  let v = 0;
  for (let i = 0; i < NCARD; i++) v += R.hand[seat][i] * cardPoints(i);
  x[o + 20] = q(v, 60); // 224
}

/** game.pyx's bid_rank: the rank whose cards a seat bids with. */
function bidRank(R: RoundView, seat: number): number {
  return R.openSeat ? R.ranks[seat] : R.rank;
}

/**
 * Port of encode_bid: the hand as it would play under the trump that stands
 * after this bid or pass. Writes SETUP_DIM bytes into x (zeroed here).
 */
export function encodeBid(
  R: RoundView,
  seat: number,
  bid: { seat: number; card: number; count: number },
  x: Uint8Array,
): void {
  x.fill(0);
  const top = bid.count ? bid : R.bid;
  const T = new Trump(
    bidRank(R, top.seat >= 0 ? top.seat : seat),
    top.seat < 0 || top.card >= SMALL_JOKER ? -1 : Math.floor(top.card / 13),
    policyFromHouse(R.H),
  );
  const V: View = { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) };
  makeView(T, R.hand[seat], V);
  encodeSetup(R, seat, T, V, x);
  const o = 3 * SLOTS + 60; // 234
  x[o] = flag(bid.count > 0);
  x[o + 1] = flag(top.seat < 0);
  x[o + 2] = top.seat >= 0 ? q(top.count, 2) : 0;
  if (top.seat >= 0) {
    const who = top.seat;
    x[o + 3] = flag(who === seat);
    x[o + 4] = flag(who !== seat && !R.ff && (who - seat) % 2 === 0);
    x[o + 5] = flag(top.card === SMALL_JOKER);
    x[o + 6] = flag(top.card > SMALL_JOKER);
    x[o + 7] = flag(who === R.landlord);
  }
  x[o + 8] = q(R.drawn, R.ncards - R.ksize);
  x[o + 9] = flag(R.drawn === R.ncards - R.ksize);
}

/** Port of encode_bury. Writes SETUP_DIM bytes into x (zeroed here). */
export function encodeBury(R: RoundView, card: number, x: Uint8Array): void {
  x.fill(0);
  const T = R.T;
  const es = T.es[card];
  const s = R.burier; // the burier, who may differ from the landlord after a steal
  const cnt = new Int8Array(MAXI);
  const V: View = { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) };
  makeView(T, R.hand[s], V);
  encodeSetup(R, s, T, V, x);
  let o = 3 * SLOTS + 70; // 244
  x[o + V.slot[card]] = ONE;
  for (let c = 0; c < NCARD; c++) {
    x[o + SLOTS + V.slot[c]] = q(R.kitty[c], 2);
  }
  o += 2 * SLOTS; // 360
  x[o] = q(R.ksize - R.buried, 8);
  x[o + 1] = q(cardPoints(card), 10);
  x[o + 2] = flag(es === TRUMP);
  x[o + 3] = flag(R.hand[s][card] > 1);
  x[o + 4] = q(suitCounts(T, R.hand[s], es, cnt), 10);
  x[o + 5] = q(T.pos[card], 12);
}

/** Port of encode_call. Writes SETUP_DIM bytes into x (zeroed here). */
export function encodeCall(
  R: RoundView,
  card: number,
  skip: number,
  x: Uint8Array,
): void {
  x.fill(0);
  const T = R.T;
  const s = R.landlord;
  const V: View = { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) };
  makeView(T, R.hand[s], V);
  encodeSetup(R, s, T, V, x);
  if (skip > 3) {
    x[SETUP_DIM_4 + TABLE + 2] = q(skip - 3, 4); // absolute 573
  }
  const o = 3 * SLOTS + 70 + 2 * SLOTS + 6; // 366
  x[o + V.slot[card]] = ONE;
  if (skip < 4) {
    x[o + SLOTS + skip] = ONE;
  }
  x[o + SLOTS + 4] = q(R.hand[s][card], 2);
  x[o + SLOTS + 5] = flag(R.hand[s][card] > skip);
  for (let i = 0; i < Math.min(R.called, 3); i++) {
    x[o + SLOTS + 6 + i] = flag(R.fcard[i] === card);
  }
}
