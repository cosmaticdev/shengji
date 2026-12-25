/**
 * Network input features — an exact TypeScript port of
 * shengji_bot/engine/features.pyx (constants and structs from features.pxd)
 * from https://github.com/cosmaticdev/Shengji-Bot.
 *
 * Information is layered by tier, and a tier is a hard limit: blocks above it
 * stay zero in training and in play.
 *
 *     tier 1  own hand, the trick on the table, trump, seats and teams
 *     tier 2  + the score
 *     tier 3  + who has shown out of which suit, and (as landlord) the buried cards
 *     tier 4  + card counting: every card not yet accounted for, and who has run
 *             out of pairs in which suit
 *     tier 5  + who played each card, and which cards players have shown but
 *             still hold (for the next five players)
 *
 * Features are bytes in units of 1/ONE so that self-play can store them
 * compactly; the network divides by ONE.
 *
 * encode_holders (the belief-network target) is deliberately not ported: the
 * browser never trains the belief network.
 *
 * The Cython code advances a raw uint8_t* between blocks; here an offset
 * variable plays the same role, advanced at exactly the same points (including
 * the advances that sit outside the tier gates).
 */

import {
  Trump,
  NCARD,
  NES,
  TRUMP,
  SMALL_JOKER,
  MAXI,
  cardPoints,
  suitCounts,
  formatFromPlay,
  beats,
  unitBeatable,
  emptyFormat,
} from "./rules";
import {
  RoundView,
  ONE,
  SLOTS,
  MEMORY,
  unseenCards,
  othersVoid,
  attackPoints,
} from "./round";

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

/** Port of _q: num / den as a byte, saturating. */
function q(num: number, den: number): number {
  const v = Math.floor((num * ONE + Math.floor(den / 2)) / den);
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
  const step = 20 * R.d;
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
  x[o + 14 + R.n - 4] = ONE;
  x[o + 19 + R.d - 2] = ONE;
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
    x[o + 12 + V.suit[R.lead.suit]] = ONE;
    x[o + 17] = flag(R.win.suit === TRUMP);
    x[o + 18] = q(T.pos[R.win.u[R.win.nu - 1].c[0]], 12);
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
  for (k = 1; k < R.n; k++) {
    // who sits where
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
    x[o] = q(v, 2 * step);
    x[o + 1] = q(own, 2 * step);
    x[o + 2] = q(others, 2 * step);
    x[o + 3] = q(hidden, 2 * step);
    for (i = 0; i < 10; i++) {
      // each level boundary, and halfway to it
      x[o + 4 + i] = flag(v >= Math.floor((step * i) / 2) && v > 0);
    }
  }
  o += 14;

  // -- tier 3: remembered voids and the landlord's own kitty --
  if (tier >= 3) {
    for (k = 1; k < R.n; k++) {
      s = (seat + k) % R.n;
      for (es = 0; es < NES; es++) {
        x[o + (k - 1) * NES + V.suit[es]] = flag(R.voids[s][es] !== 0);
      }
    }
    if (seat === R.landlord) {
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
    for (k = 1; k < R.n; k++) {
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
  x.fill(0);
  let o = 0;
  const n = cards.length;
  for (let i = 0; i < n; i++) {
    const c = cards[i];
    counts[c] += 1;
    used[T.es[c]] += 1;
    pts += cardPoints(c);
    big = Math.max(big, T.pos[c]);
    if (T.es[c] === TRUMP) trumps += 1;
  }
  thermo(C.V, counts, 3, x, o);
  o += 3 * SLOTS;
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
  o += 10;
  x[o] = q(n, 5);
  x[o + 1] = q(pts, 20);
  x[o + 2] = flag(pts > 0);
  x[o + 3] = flag(suits > 1);
  x[o + 4] = q(split, 2);
  x[o + 5] = q(emptied, 2);
  x[o + 6] = q(trumps, 4);
  x[o + 7] = q(big, 12);
  if (R.played === 0) {
    const f = emptyFormat();
    formatFromPlay(T, cards, f);
    suitCounts(T, C.unseen, f.suit, cnt);
    let safe = true;
    for (let i = 0; i < f.nu; i++) {
      wide = Math.max(wide, f.u[i].w);
      long_ = Math.max(long_, f.u[i].len);
      if (!C.free_suit[f.suit] && unitBeatable(T, f.suit, cnt, f.u[i])) {
        safe = false;
      }
    }
    x[o + 8] = flag(safe);
    x[o + 9] = flag(f.nu > 1);
    x[o + 10] = flag(f.nu > 1 && !safe);
    x[o + 11] = q(wide, 2);
    x[o + 12] = q(long_, 3);
    x[o + 13] = flag(f.suit === TRUMP);
  } else {
    const out = emptyFormat();
    const win = beats(T, R.lead, R.win, cards, out);
    x[o + 14] = flag(win);
    x[o + 15] = flag(win && T.es[cards[0]] === TRUMP && R.lead.suit !== TRUMP);
    x[o + 16] = flag(win && R.played === R.n - 1);
    // Points moving towards or away from this player's side.
    const rel = relation(R, seat, R.winner);
    x[o + 17] = win || rel === 0 ? q(pts, 20) : 0;
    x[o + 18] = !win && rel === 1 ? q(pts, 20) : 0;
    if (win) {
      suitCounts(T, C.unseen, out.suit, cnt);
      let safe = true;
      for (let i = 0; i < out.nu; i++) {
        if (unitBeatable(T, out.suit, cnt, out.u[i])) safe = false;
      }
      x[o + 19] = flag(safe);
    }
  }
}

// ------------------------------------------- bidding, kitty, friends (setup phase)

/**
 * Port of _encode_setup: hand under trump T, and the table. Uses the first
 * 3 * SLOTS + 60 features; writes at x[off ..].
 */
function encodeSetup(
  R: RoundView,
  seat: number,
  T: Trump,
  V: View,
  x: Uint8Array,
  off: number,
): void {
  const cnt = new Int8Array(MAXI);
  let o = off;
  thermo(V, R.hand[seat], 3, x, o);
  o += 3 * SLOTS;
  x[o + T.rank] = ONE;
  x[o + 13] = flag(T.suit < 0);
  x[o + 14 + R.n - 4] = ONE;
  x[o + 19 + R.d - 2] = ONE;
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
  o += 30;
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
  x[o + 20] = q(v, 60);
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
    R.rank,
    top.seat < 0 || top.card >= SMALL_JOKER ? -1 : Math.floor(top.card / 13),
  );
  const V: View = { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) };
  makeView(T, R.hand[seat], V);
  encodeSetup(R, seat, T, V, x, 0);
  const o = 3 * SLOTS + 60;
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
  const s = R.landlord;
  const cnt = new Int8Array(MAXI);
  const V: View = { slot: new Uint8Array(NCARD), suit: new Uint8Array(NES) };
  makeView(T, R.hand[s], V);
  encodeSetup(R, s, T, V, x, 0);
  let o = 3 * SLOTS + 70;
  x[o + V.slot[card]] = ONE;
  for (let c = 0; c < NCARD; c++) {
    x[o + SLOTS + V.slot[c]] = q(R.kitty[c], 2);
  }
  o += 2 * SLOTS;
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
  encodeSetup(R, s, T, V, x, 0);
  const o = 3 * SLOTS + 70 + 2 * SLOTS + 6;
  x[o + V.slot[card]] = ONE;
  x[o + SLOTS + skip] = ONE;
  x[o + SLOTS + 4] = q(R.hand[s][card], 2);
  x[o + SLOTS + 5] = flag(R.hand[s][card] > skip);
  for (let i = 0; i < R.called; i++) {
    x[o + SLOTS + 6 + i] = flag(R.fcard[i] === card);
  }
}
