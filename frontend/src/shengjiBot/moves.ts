/**
 * Candidate plays for bots — an exact TypeScript port of
 * shengji_bot/engine/moves.pyx (and moves.pxd's MAXC / Moves struct) from
 * https://github.com/cosmaticdev/Shengji-Bot, at the format-5 revision
 * (rainbow leads and answers, bombs, protect-aware following, and the `whole`
 * flag for protected longer tuples).
 *
 * A follower can have thousands of legal plays that differ only in which low
 * cards are thrown away. Bots choose from a list of at most MAXC: every single,
 * tuple and tractor worth leading, every way to meet the led format, and a
 * spread of sensible discards. Everything listed is legal.
 *
 * What a bot may know when generating moves depends on its tier (see
 * features.pyx). Only tiers that count cards use played cards to tell which
 * throws are safe.
 */

import {
  Trump,
  Req,
  Format,
  NCARD,
  NES,
  TRUMP,
  RAINBOW,
  SMALL_JOKER,
  MAXD,
  MAXP,
  MAXU,
  MAXI,
  MAXT,
  PROTECT_ALL,
  PROTECT_LONGER,
  PROTECT_BOTH,
  cardPoints,
  suitCounts,
  decompose,
  formatFromPlay,
  requirements,
  bindingReq,
  wholeReq,
  canMatch,
  isLegalFollow,
  rainbowFits,
  beatable,
  beats,
  unitBeatable,
  emptyFormat,
} from "./rules";
import { RoundView, unseenCards, othersVoid } from "./round";

export const MAXC = 160; // candidate plays kept per call (moves.pxd)

// uint64 constants for the splitmix-style _mix. BigInt literals would need an
// ES2020 target, which this project does not use, so build them with BigInt().
const MASK64 = BigInt("0xffffffffffffffff");
const MIX_MULT1 = BigInt("0x9e3779b97f4a7c15");
const MIX_MULT2 = BigInt("0xbf58476d1ce4e5b9");
const MIX_MULT3 = BigInt("0x94d049bb133111eb");
const SHR30 = BigInt(30);
const SHR27 = BigInt(27);
const SHR31 = BigInt(31);

/** Port of _mix: the uint64 hash of one card. */
function mix(c: number): bigint {
  let z = (BigInt(c + 1) * MIX_MULT1) & MASK64;
  z = ((z ^ (z >> SHR30)) * MIX_MULT2) & MASK64;
  z = ((z ^ (z >> SHR27)) * MIX_MULT3) & MASK64;
  return (z ^ (z >> SHR31)) & MASK64;
}

/** A play under construction, mirroring the Cython Play struct {n, c[MAXP]}. */
class PlayBuf {
  c: number[] = new Array(MAXP).fill(0);
  n = 0;
}

/** Port of the Moves struct: the candidate list plus its dedup hashes. */
export class Moves {
  p: number[][] = [];
  h: bigint[] = [];
  n = 0;

  reset(): void {
    this.p.length = 0;
    this.h.length = 0;
    this.n = 0;
  }

  /**
   * Port of _add: skip when the list is full or the play is empty, dedup by
   * the uint64 hash of the cards (sum of _mix per card, wrapping), else append
   * a copy of the play.
   */
  add(play: number[]): void {
    if (this.n === MAXC || play.length === 0) return;
    let h = BigInt(0);
    for (let i = 0; i < play.length; i++) {
      h = (h + mix(play[i])) & MASK64;
    }
    for (let i = 0; i < this.n; i++) {
      if (this.h[i] === h) return;
    }
    this.p[this.n] = play.slice();
    this.h[this.n] = h;
    this.n += 1;
  }
}

function addBuf(M: Moves, p: PlayBuf): void {
  M.add(p.c.slice(0, p.n));
}

//-------------------------------------------------------------------- discards

interface Pool {
  n: number;
  card: number[]; // [NCARD]
  cnt: number[]; // [NCARD]
  key: number[]; // [NCARD]
}

function newPool(): Pool {
  return {
    n: 0,
    card: new Array(NCARD).fill(0),
    cnt: new Array(NCARD).fill(0),
    key: new Array(NCARD).fill(0),
  };
}

/** Extend `base` with the `need` cards of lowest key. Port of _greedy. */
function greedy(P: Pool, base: PlayBuf, need: number, M: Moves): void {
  const p = new PlayBuf();
  p.c = base.c.slice();
  p.n = base.n;
  const used = new Array(NCARD).fill(false);
  while (need > 0) {
    let best = -1;
    for (let i = 0; i < P.n; i++) {
      if (!used[i] && (best < 0 || P.key[i] < P.key[best])) best = i;
    }
    if (best < 0) return;
    used[best] = true;
    const take = Math.min(need, P.cnt[best]);
    for (let k = 0; k < take; k++) {
      p.c[p.n] = P.card[best];
      p.n += 1;
    }
    need -= take;
  }
  addBuf(M, p);
}

/** Port of _every: every way to pick `need` cards from the pool. */
function every(P: Pool, at: number, p: PlayBuf, need: number, M: Moves): void {
  if (need === 0) {
    addBuf(M, p);
    return;
  }
  if (at === P.n) return;
  for (let k = Math.min(need, P.cnt[at]); k >= 0; k--) {
    for (let i = 0; i < k; i++) p.c[p.n + i] = P.card[at];
    p.n += k;
    every(P, at + 1, p, need - k, M);
    p.n -= k;
  }
}

/**
 * Extend `base` with `need` cards from `pool` (card-id indexed counts): all
 * ways if few, else a spread. Port of _fill.
 */
function fill(
  T: Trump,
  pool: Uint8Array,
  base: PlayBuf,
  need: number,
  M: Moves,
): void {
  if (need === 0) {
    addBuf(M, base);
    return;
  }
  const P = newPool();
  const suits = new Array(NES).fill(false);
  for (let c = 0; c < NCARD; c++) {
    if (pool[c]) {
      P.card[P.n] = c;
      P.cnt[P.n] = pool[c];
      P.n += 1;
      suits[T.es[c]] = true;
    }
  }
  // ways[j] = number of ways to pick j cards from the pool so far (a double in
  // the Cython original; JS numbers are the same IEEE-754 doubles).
  const ways = new Array(64).fill(0);
  ways[0] = 1;
  for (let i = 0; i < P.n; i++) {
    for (let j = Math.min(need, 63); j >= 1; j--) {
      for (let k = 1; k <= Math.min(j, P.cnt[i]); k++) {
        ways[j] += ways[j - k];
      }
    }
  }
  if (need === 1 || ways[Math.min(need, 63)] <= 24) {
    const tmp = new PlayBuf();
    tmp.c = base.c.slice();
    tmp.n = base.n;
    every(P, 0, tmp, need, M);
    return;
  }
  const low = new Array(NCARD).fill(0);
  for (let i = 0; i < P.n; i++) {
    const c = P.card[i];
    low[i] = T.pos[c] + (T.es[c] === TRUMP ? 200 : 0);
  }
  // Cheapest cards, keeping points and pairs.
  for (let i = 0; i < P.n; i++) {
    P.key[i] =
      low[i] +
      60 * (cardPoints(P.card[i]) > 0 ? 1 : 0) +
      20 * (P.cnt[i] > 1 ? 1 : 0);
  }
  greedy(P, base, need, M);
  // The same, but emptying one plain suit first.
  for (let es = 0; es < 4; es++) {
    if (suits[es]) {
      for (let i = 0; i < P.n; i++) {
        P.key[i] =
          low[i] +
          60 * (cardPoints(P.card[i]) > 0 ? 1 : 0) -
          100 * (T.es[P.card[i]] === es ? 1 : 0);
      }
      greedy(P, base, need, M);
    }
  }
  // Cheapest regardless of pairs, then regardless of points.
  for (let i = 0; i < P.n; i++) {
    P.key[i] = low[i] + 60 * (cardPoints(P.card[i]) > 0 ? 1 : 0);
  }
  greedy(P, base, need, M);
  for (let i = 0; i < P.n; i++) {
    P.key[i] = low[i];
  }
  greedy(P, base, need, M);
  // Never points, even at the price of trumps.
  for (let i = 0; i < P.n; i++) {
    const v = cardPoints(P.card[i]);
    P.key[i] = low[i] + (v === 10 ? 400 : v === 5 ? 300 : 0);
  }
  greedy(P, base, need, M);
  // As many points as possible (for a partner who is winning), tens before kings.
  for (let i = 0; i < P.n; i++) {
    const v = cardPoints(P.card[i]);
    P.key[i] = low[i] - (v === 10 ? 400 : v === 5 ? 350 : 0);
  }
  greedy(P, base, need, M);
  for (let i = 0; i < P.n; i++) {
    const v = cardPoints(P.card[i]);
    P.key[i] =
      T.pos[P.card[i]] -
      (v === 10 ? 400 : v === 5 ? 350 : 0) +
      (T.es[P.card[i]] === TRUMP ? 600 : 0);
  }
  greedy(P, base, need, M);
  // A single point card with cheap company.
  for (const v of [5, 10]) {
    let k = -1;
    for (let i = 0; i < P.n; i++) {
      P.key[i] =
        low[i] +
        60 * (cardPoints(P.card[i]) > 0 ? 1 : 0) +
        20 * (P.cnt[i] > 1 ? 1 : 0);
      if (cardPoints(P.card[i]) === v && (k < 0 || low[i] < low[k])) k = i;
    }
    if (k >= 0) {
      const tmp = new PlayBuf();
      tmp.c = base.c.slice();
      tmp.n = base.n;
      tmp.c[tmp.n] = P.card[k];
      tmp.n += 1;
      P.cnt[k] -= 1;
      if (P.cnt[k] === 0) P.key[k] = 10000;
      greedy(P, tmp, need - 1, M);
      P.cnt[k] += 1;
    }
  }
  // Highest cards.
  for (let i = 0; i < P.n; i++) {
    P.key[i] = -T.pos[P.card[i]] + (T.es[P.card[i]] === TRUMP ? 200 : 0);
  }
  greedy(P, base, need, M);
}

//----------------------------------------------------- meeting a requirement

interface Enum {
  T: Trump;
  es: number;
  size: number;
  cap: number; // stop once M.n reaches this
  step: number; // +1 weakest first, -1 strongest first
  nodes: number;
  /** Use only whole piles, where longer tuples are protected. */
  whole: boolean;
  r: Req;
  M: Moves;
  cnt: Int8Array; // [MAXI]
  took: Int8Array; // [MAXI]
}

/** Port of _emit: build the play from took[], then fill from the rest. */
function emit(E: Enum): void {
  const p = new PlayBuf();
  const pool = new Uint8Array(NCARD);
  const n = E.T.n[E.es];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < E.took[i]; k++) {
      p.c[p.n] = E.T.order[E.es][i];
      p.n += 1;
    }
    pool[E.T.order[E.es][i]] = E.cnt[i];
  }
  fill(E.T, pool, p, E.size - p.n, E.M);
}

/** Port of _tuples (with the `whole` flag for protected longer tuples). */
function tuples(E: Enum, w: number, left: number, at: number): void {
  const n = E.T.n[E.es];
  E.nodes += 1;
  if (E.M.n >= E.cap || E.nodes > 4000) return;
  while (left === 0) {
    w -= 1;
    if (w < 2) {
      emit(E);
      return;
    }
    left = E.r.nt[w];
    at = E.step > 0 ? 0 : n - 1;
  }
  while (0 <= at && at < n) {
    if (E.cnt[at] === w || (E.cnt[at] > w && !E.whole)) {
      E.cnt[at] -= w;
      E.took[at] += w;
      tuples(E, w, left - 1, at);
      E.cnt[at] += w;
      E.took[at] -= w;
    }
    at += E.step;
  }
}

/** Port of _chains (with the `whole` flag). */
function chains(E: Enum, k: number, j: number, at: number): void {
  const n = E.T.n[E.es];
  E.nodes += 1;
  if (E.M.n >= E.cap || E.nodes > 4000) return;
  if (k === E.r.nadj) {
    tuples(E, MAXD + 1, 0, 0); // w starts at MAXD + 1 and is decremented first
    return;
  }
  if (j < 0) {
    let i = E.step > 0 ? 0 : n - 1;
    while (0 <= i && i < n) {
      if (E.cnt[i] >= E.r.aw[k][0]) chains(E, k, 0, i);
      i += E.step;
    }
    return;
  }
  const w = E.r.aw[k][j];
  if (E.cnt[at] < w || (E.whole && E.cnt[at] > w)) return;
  E.cnt[at] -= w;
  E.took[at] += w;
  if (j + 1 === E.r.alen[k]) {
    chains(E, k + 1, -1, 0);
  } else {
    for (let s = 0; s < E.T.nsucc[E.es][at]; s++) {
      chains(E, k, j + 1, E.T.succ[E.es][at][s]);
    }
  }
  E.cnt[at] += w;
  E.took[at] -= w;
}

/**
 * List plays from one suit that satisfy `r`, cheap ones and strong ones first.
 * Port of _meet.
 */
function meet(
  T: Trump,
  es: number,
  cnt: Int8Array,
  r: Req,
  size: number,
  room: number,
  whole: boolean,
  M: Moves,
): void {
  const E: Enum = {
    T,
    es,
    size,
    cap: 0,
    step: 1,
    nodes: 0,
    whole,
    r,
    M,
    cnt: cnt.slice(),
    took: new Int8Array(MAXI),
  };
  const start = M.n;
  for (let turn = 0; turn < 2; turn++) {
    E.step = turn === 0 ? 1 : -1;
    E.cap = Math.min(MAXC, start + (E.step > 0 ? Math.floor(room / 2) : room));
    E.nodes = 0;
    chains(E, 0, -1, 0);
  }
}

//------------------------------------------------------------------- leading

/** Port of _push: append `w` copies of the idx-th card of suit `es`. */
function push(T: Trump, es: number, idx: number, w: number, p: PlayBuf): void {
  for (let i = 0; i < w; i++) {
    p.c[p.n] = T.order[es][idx];
    p.n += 1;
  }
}

/** Port of _runs: every tractor prefix of width `w` starting at `at`. */
function runs(
  T: Trump,
  es: number,
  cnt: Int8Array,
  w: number,
  at: number,
  p: PlayBuf,
  len: number,
  M: Moves,
): void {
  // Leave room for all groups of a hand.
  if (cnt[at] < w || len === MAXT || M.n >= MAXC - 64) return;
  push(T, es, at, w, p);
  if (len >= 1 + T.P.length) addBuf(M, p);
  for (let s = 0; s < T.nsucc[es][at]; s++) {
    runs(T, es, cnt, w, T.succ[es][at][s], p, len + 1, M);
  }
  p.n -= w;
}

/**
 * Port of _rainbow_leads: cards of one rank over four suits — all of them, as
 * few as possible, and safe throws.
 */
function rainbowLeads(
  T: Trump,
  hand: Uint8Array,
  unseen: Uint8Array,
  M: Moves,
): void {
  const every = new PlayBuf();
  const few = new PlayBuf();
  const safe = new PlayBuf();
  const f = emptyFormat();
  let sure = 0;
  for (let r = 0; r < 13; r++) {
    every.n = 0;
    few.n = 0;
    for (let s = 0; s < 4; s++) {
      const c = s * 13 + r;
      for (let i = 0; i < hand[c]; i++) {
        every.c[every.n] = c;
        every.n += 1;
      }
      if (hand[c]) {
        few.c[few.n] = c;
        few.n += 1;
      }
    }
    for (let s = 0; s < 4; s++) {
      const c = s * 13 + r;
      for (let i = 1; i < hand[c]; i++) {
        if (few.n < T.P.rainbow) {
          few.c[few.n] = c;
          few.n += 1;
        }
      }
    }
    if (
      every.n < T.P.rainbow ||
      !formatFromPlay(T, every.c.slice(0, every.n), f) ||
      f.suit !== RAINBOW
    ) {
      continue;
    }
    addBuf(M, every);
    addBuf(M, few);
    if (beatable(T, unseen, f) < 0) {
      sure += 1;
      for (let i = 0; i < every.n; i++) {
        safe.c[safe.n] = every.c[i];
        safe.n += 1;
      }
    }
  }
  if (sure > 1) addBuf(M, safe);
}

/** Port of _lead_moves. */
export function leadMoves(
  R: RoundView,
  seat: number,
  tier: number,
  M: Moves,
): void {
  const T = R.T;
  const unseen = new Uint8Array(NCARD);
  const cnt = new Int8Array(MAXI);
  const out = new Int8Array(MAXI);
  unseenCards(R, seat, tier, unseen);
  if (T.P.rainbow) {
    rainbowLeads(T, R.hand[seat], unseen, M);
  }
  for (let es = 0; es < NES; es++) {
    const total = suitCounts(T, R.hand[seat], es, cnt);
    if (total === 0) continue;
    // Throws: every unit nobody can beat, and (as a gamble) a whole plain suit.
    const f = emptyFormat();
    decompose(T, es, cnt, f);
    if (f.nu > 1) {
      suitCounts(T, unseen, es, out);
      const freeSuit = othersVoid(R, seat, tier, es);
      const p = new PlayBuf();
      const whole = new PlayBuf();
      let safe = 0;
      for (let i = 0; i < f.nu; i++) {
        for (let j = 0; j < f.u[i].len; j++) {
          push(T, es, T.idx[f.u[i].c[j]], f.u[i].w, whole);
        }
        if (freeSuit || !unitBeatable(T, es, out, f.u[i])) {
          safe += 1;
          for (let j = 0; j < f.u[i].len; j++) {
            push(T, es, T.idx[f.u[i].c[j]], f.u[i].w, p);
          }
        }
      }
      if (safe > 1) addBuf(M, p);
      if (es !== TRUMP && total <= 10) addBuf(M, whole);
    }
    let top = 0;
    for (let i = 0; i < T.n[es]; i++) {
      top = Math.max(top, cnt[i]);
    }
    // range(top, max(1, 1 + P.width), -1) stops before the bound, so the
    // smallest width tried is one more than it.
    for (let w = top; w > Math.max(1, 1 + T.P.width); w--) {
      for (let i = 0; i < T.n[es]; i++) {
        const p = new PlayBuf();
        runs(T, es, cnt, w, i, p, 0, M);
      }
    }
    for (let w = top; w >= 1; w--) {
      for (let i = 0; i < T.n[es]; i++) {
        if (cnt[i] >= w) {
          const p = new PlayBuf();
          push(T, es, i, w, p);
          addBuf(M, p);
        }
      }
    }
  }
}

//----------------------------------------------------------------- following

/**
 * Move a trump group, or a run of `left` groups, from cnt to p. On success the
 * cards stay taken; on failure everything is restored. Port of _take_run.
 */
function takeRun(
  T: Trump,
  cnt: Int8Array,
  w: number,
  left: number,
  at: number,
  p: PlayBuf,
): boolean {
  if (cnt[at] < w) return false;
  cnt[at] -= w;
  push(T, TRUMP, at, w, p);
  if (left === 1) return true;
  for (let s = 0; s < T.nsucc[TRUMP][at]; s++) {
    if (takeRun(T, cnt, w, left - 1, T.succ[TRUMP][at][s], p)) return true;
  }
  cnt[at] += w;
  p.n -= w;
  return false;
}

/**
 * Add the lowest trumps that beat an earlier ruff of a throw, unit by unit.
 * Port of _cheapest_overruff.
 */
function cheapestOverruff(R: RoundView, trumps: Int8Array, M: Moves): void {
  const T = R.T;
  const cnt = trumps.slice();
  const used = new Array(MAXU).fill(false);
  const out = emptyFormat();
  const p = new PlayBuf();
  for (let k = 0; k < R.win.nu; k++) {
    let b = -1;
    for (let i = 0; i < R.win.nu; i++) {
      // longest, then widest, then strongest unit to beat
      if (used[i]) continue;
      if (b < 0) {
        b = i;
        continue;
      }
      const u = R.win.u[i];
      const v = R.win.u[b];
      let ok: boolean;
      if (u.len !== v.len) ok = u.len > v.len;
      else if (u.w !== v.w) ok = u.w > v.w;
      else ok = T.pos[u.c[0]] > T.pos[v.c[0]];
      if (ok) b = i;
    }
    used[b] = true;
    let ok = false;
    for (let i = 0; i < T.n[TRUMP]; i++) {
      if (
        T.opos[TRUMP][i] > T.pos[R.win.u[b].c[0]] &&
        takeRun(T, cnt, R.win.u[b].w, R.win.u[b].len, i, p)
      ) {
        ok = true;
        break;
      }
    }
    if (!ok) return;
  }
  if (beats(T, R.lead, R.win, p.c.slice(0, p.n), out)) {
    addBuf(M, p);
  }
}

/** Port of the Ranks struct: state for answering a rainbow lead. */
interface Ranks {
  T: Trump;
  f: Format;
  M: Moves;
  hand: Uint8Array;
  have: Uint8Array; // [13]
  take: Uint8Array; // [13]
  step: number;
  cap: number;
  nodes: number;
}

/** Port of _answer_ranks: choose the ranks that answer each unit of a rainbow. */
function answerRanks(E: Ranks, k: number): void {
  E.nodes += 1;
  if (E.M.n >= E.cap || E.nodes > 4000) return;
  if (k === E.f.nu) {
    const p = new PlayBuf();
    for (let r = 0; r < 13; r++) {
      let left = E.take[r];
      for (let turn = 0; turn < 2; turn++) {
        // trumps last
        for (let s = 0; s < 4; s++) {
          if ((E.T.es[s * 13 + r] === TRUMP ? 1 : 0) !== turn) continue;
          const take = Math.min(left, E.hand[s * 13 + r]);
          for (let i = 0; i < take; i++) {
            p.c[p.n] = s * 13 + r;
            p.n += 1;
          }
          left -= take;
        }
      }
    }
    addBuf(E.M, p);
    return;
  }
  let r = E.step > 0 ? 0 : 12;
  while (0 <= r && r < 13) {
    if (E.have[r] >= E.f.u[k].w) {
      E.have[r] -= E.f.u[k].w;
      E.take[r] += E.f.u[k].w;
      answerRanks(E, k + 1);
      E.have[r] += E.f.u[k].w;
      E.take[r] -= E.f.u[k].w;
    }
    r += E.step;
  }
}

/** Port of _answer_rainbow. */
function answerRainbow(R: RoundView, seat: number, M: Moves): void {
  const T = R.T;
  if (!rainbowFits(R.hand[seat], R.lead)) {
    const none = new PlayBuf();
    fill(T, R.hand[seat], none, R.lead.size, M);
    return;
  }
  const E: Ranks = {
    T,
    f: R.lead,
    M,
    hand: R.hand[seat],
    have: new Uint8Array(13),
    take: new Uint8Array(13),
    step: 1,
    cap: 32,
    nodes: 0,
  };
  for (let c = 0; c < SMALL_JOKER; c++) {
    E.have[c % 13] += E.hand[c];
  }
  E.step = 1;
  E.cap = 32;
  E.nodes = 0;
  answerRanks(E, 0);
  E.step = -1;
  E.cap = 64;
  E.nodes = 0;
  answerRanks(E, 0);
}

/** Port of _keep_legal: filter all candidates through is_legal_follow. */
function keepLegal(R: RoundView, seat: number, M: Moves): void {
  let n = 0;
  for (let i = 0; i < M.n; i++) {
    if (isLegalFollow(R.T, R.hand[seat], R.lead, M.p[i])) {
      M.p[n] = M.p[i];
      M.h[n] = M.h[i];
      n += 1;
    }
  }
  M.n = n;
  M.p.length = n;
  M.h.length = n;
}

/** Port of _find_legal: try all ways to follow suit until one is legal. */
function findLegal(
  R: RoundView,
  seat: number,
  cnt: Int8Array,
  at: number,
  p: PlayBuf,
  M: Moves,
): boolean {
  const es = R.lead.suit;
  const need = R.lead.size - p.n;
  if (need === 0) {
    if (!isLegalFollow(R.T, R.hand[seat], R.lead, p.c.slice(0, p.n))) {
      return false;
    }
    addBuf(M, p);
    return true;
  }
  if (at === R.T.n[es]) return false;
  for (let i = 0; i <= Math.min(need, cnt[at]); i++) {
    const k = Math.min(need, cnt[at]) - i;
    push(R.T, es, at, k, p);
    if (findLegal(R, seat, cnt, at + 1, p, M)) return true;
    p.n -= k;
  }
  return false;
}

/**
 * Choose from more cards of the led suit than are needed. Port of _follow_suit
 * (protect-policy-aware).
 */
function followSuit(
  R: RoundView,
  seat: number,
  cnt: Int8Array,
  M: Moves,
): void {
  const T = R.T;
  const f = R.lead;
  const pool = new Uint8Array(NCARD);
  const none = new PlayBuf();
  const protect = T.P.protect;
  if (
    protect !== PROTECT_ALL &&
    protect !== PROTECT_LONGER &&
    protect !== PROTECT_BOTH
  ) {
    meet(T, f.suit, cnt, bindingReq(T, f.suit, cnt, f), f.size, 64, false, M);
    return;
  }
  for (let c = 0; c < T.n[f.suit]; c++) {
    pool[T.order[f.suit][c]] = cnt[c];
  }
  if (protect === PROTECT_ALL) {
    const r = requirements(T, f).r[0];
    if (canMatch(T, f.suit, cnt, r)) {
      meet(T, f.suit, cnt, r, f.size, 48, false, M);
    }
    fill(T, pool, none, f.size, M);
    return;
  }
  meet(T, f.suit, cnt, wholeReq(T, f.suit, cnt, f), f.size, 48, true, M);
  meet(T, f.suit, cnt, bindingReq(T, f.suit, cnt, f), f.size, 48, false, M);
  fill(T, pool, none, f.size, M);
  keepLegal(R, seat, M);
  if (M.n === 0) {
    findLegal(R, seat, cnt, 0, none, M);
  }
}

/** Port of _follow_moves. */
export function followMoves(R: RoundView, seat: number, M: Moves): void {
  const T = R.T;
  const f = R.lead;
  const pool = new Uint8Array(NCARD);
  const cnt = new Int8Array(MAXI);
  const base = new PlayBuf();
  const need = f.size;
  if (f.suit === RAINBOW) {
    answerRainbow(R, seat, M);
    return;
  }
  if (T.P.bombs && need >= 4) {
    for (let c = 0; c < NCARD; c++) {
      if (R.hand[seat][c] >= need) {
        base.n = need;
        for (let i = 0; i < need; i++) base.c[i] = c;
        if (isLegalFollow(T, R.hand[seat], f, base.c.slice(0, base.n))) {
          addBuf(M, base);
        }
      }
    }
    base.n = 0;
  }
  const have = suitCounts(T, R.hand[seat], f.suit, cnt);
  base.n = 0;
  if (have > need) {
    if (need === 1) {
      for (let c = 0; c < T.n[f.suit]; c++) {
        if (cnt[c]) {
          base.n = 0;
          push(T, f.suit, c, 1, base);
          addBuf(M, base);
        }
      }
    } else {
      followSuit(R, seat, cnt, M);
    }
    return;
  }
  for (let c = 0; c < T.n[f.suit]; c++) {
    push(T, f.suit, c, cnt[c], base);
  }
  if (have === need) {
    addBuf(M, base);
    return;
  }
  if (have === 0 && f.suit !== TRUMP && need > 1) {
    const trumps = suitCounts(T, R.hand[seat], TRUMP, cnt);
    if (trumps >= need) {
      if (R.win.suit === TRUMP && f.nu > 1) {
        cheapestOverruff(R, cnt, M);
      }
      meet(T, TRUMP, cnt, requirements(T, f).r[0], need, 48, false, M);
    }
  }
  pool.set(R.hand[seat]);
  for (let c = 0; c < NCARD; c++) {
    if (T.es[c] === f.suit) pool[c] = 0;
  }
  fill(T, pool, base, need - have, M);
}

/** Port of play_moves: lead when the trick is empty, else follow. */
export function playMoves(
  R: RoundView,
  seat: number,
  tier: number,
  M: Moves,
): void {
  M.reset();
  if (R.played === 0) {
    leadMoves(R, seat, tier, M);
  } else {
    followMoves(R, seat, M);
  }
}

/** The plays a bot of this tier would consider for the seat to act. */
export function candidates(
  R: RoundView,
  seat: number,
  tier: number,
): number[][] {
  const M = new Moves();
  playMoves(R, seat, tier, M);
  return M.p.slice(0, M.n);
}
