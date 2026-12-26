/**
 * Card ordering, trick formats and move legality — an exact TypeScript port of
 * shengji_bot/engine/rules.pyx from https://github.com/cosmaticdev/Shengji-Bot
 * (itself a Cython port of rbtying/shengji mechanics, MIT licensed), at the
 * format-5 revision (policy-aware trick rules, rainbow leads, bombs and
 * protect policies).
 *
 * Cards are integers: suit * 13 + rank with suits spades, hearts, diamonds,
 * clubs (0..3) and ranks 0 (two) .. 12 (ace); 52 is the small joker and 53 the
 * big joker. Rank 13 is the no-trump rank after ace, where no card has the
 * rank (only allowed without a trump suit).
 */

import { Policy, defaultPolicy } from "./house";

export const NCARD = 54;
export const SMALL_JOKER = 52;
export const BIG_JOKER = 53;
export const TRUMP = 4; // effective-suit index of the trump suit
export const NES = 5; // number of effective suits
export const RAINBOW = 5; // stands for the suit of a rainbow lead
export const MAXD = 16; // decks
export const MAXN = 16; // players
export const MAXP = 64; // cards in one play
export const MAXU = 32; // units in one play
export const MAXI = 18; // distinct cards in one effective suit
export const MAXT = 16; // longest tractor

// Protect policies (rules.pxd): which formats a follower has to match.
export const PROTECT_LONGER = 1; // a triple need not be split for a pair, and so on
export const PROTECT_TRACTORS = 2; // only tractors draw tractors
export const PROTECT_BOTH = 3;
export const PROTECT_ALL = 4; // following suit is enough

/**
 * Order of the plain suits in the reference's global card order, by trump suit
 * (index 4 = no-trump). Each row gives the priority (1..4) of plain suits
 * 0..3; the trump suit always has priority 5. rules.pyx SUIT_ORDER.
 */
const SUIT_ORDER = [
  [4, 1, 3, 2],
  [3, 4, 2, 1],
  [1, 2, 4, 3],
  [2, 3, 1, 4],
  [3, 4, 2, 1],
];

/** `w` copies of each of `len` consecutive cards; len == 1 is a single, pair, ... */
export interface Unit {
  w: number;
  len: number;
  c: number[]; // card ids (after decompose) or suit indices (inside search)
}

export interface Format {
  suit: number;
  size: number;
  nu: number;
  u: Unit[];
}

export function emptyFormat(): Format {
  return { suit: 0, size: 0, nu: 0, u: [] };
}

export function cloneFormat(f: Format): Format {
  return {
    suit: f.suit,
    size: f.size,
    nu: f.nu,
    u: f.u.map((u) => ({ w: u.w, len: u.len, c: u.c.slice() })),
  };
}

/** Trump declaration: effective suit, strength and tractor successors per card. */
export class Trump {
  /** Trick rules this trump was built with (a copy of the house's Policy). */
  P: Policy = defaultPolicy();
  rank = 0;
  suit = -1; // 0..3, or -1 for no-trump
  es = new Int8Array(NCARD); // effective suit of each card
  pos = new Int8Array(NCARD); // strength of each card within its effective suit
  /** Place of each card in the reference's order of all cards (rules.pyx). */
  orderAll = new Uint8Array(NCARD);
  idx = new Int8Array(NCARD); // index of each card in order[es]
  n = new Int8Array(NES); // number of distinct cards per effective suit
  order: Int8Array[] = []; // cards, weakest first, per effective suit
  opos: Int8Array[] = []; // strengths, parallel to order
  nsucc: Int8Array[] = [];
  succ: Int8Array[][] = []; // succ[es][i] = indices that extend a tractor upwards

  constructor(
    rank: number,
    suit: number, // -1 for no-trump
    policy?: Policy,
  ) {
    // Rank 13 (the no-trump rank after ace) is only allowed without a suit.
    const maxRank = suit < 0 ? 13 : 12;
    if (!Number.isInteger(rank) || rank < 0 || rank > maxRank) {
      throw new Error(`rank must be 0..${maxRank}`);
    }
    if (suit < -1 || suit > 3) {
      throw new Error("suit must be 0..3 or -1");
    }
    this.rank = rank;
    this.suit = suit;
    if (policy) this.P = { ...policy };
    for (let e = 0; e < NES; e++) {
      this.order.push(new Int8Array(MAXI));
      this.opos.push(new Int8Array(MAXI));
      this.nsucc.push(new Int8Array(MAXI));
      const row: Int8Array[] = [];
      for (let i = 0; i < MAXI; i++) row.push(new Int8Array(3));
      this.succ.push(row);
    }
    this.init();
  }

  private init(): void {
    const { rank, suit, es, pos } = this;
    for (let s = 0; s < 4; s++) {
      for (let r = 0; r < 13; r++) {
        const c = s * 13 + r;
        if (r === rank) {
          es[c] = TRUMP;
          pos[c] = suit < 0 ? 0 : s === suit ? 13 : 12;
        } else {
          es[c] = s === suit ? TRUMP : s;
          pos[c] = r - (r > rank ? 1 : 0);
        }
      }
    }
    es[SMALL_JOKER] = TRUMP;
    es[BIG_JOKER] = TRUMP;
    pos[SMALL_JOKER] = suit < 0 ? 1 : 14;
    pos[BIG_JOKER] = suit < 0 ? 2 : 15;
    // Card ids already run in the reference's tie-break order, so a stable
    // sweep by strength reproduces its total order.
    for (let p = 0; p < 16; p++) {
      for (let c = 0; c < NCARD; c++) {
        if (pos[c] === p) {
          const e = es[c];
          this.idx[c] = this.n[e];
          this.order[e][this.n[e]] = c;
          this.opos[e][this.n[e]] = p;
          this.n[e] += 1;
        }
      }
    }
    // The reference's order of all cards: plain suits by SUIT_ORDER priority,
    // then the trump suit (rules.pyx trump_init).
    let k = 0;
    const so = SUIT_ORDER[suit < 0 ? 4 : suit];
    for (let p = 1; p <= 5; p++) {
      for (let e = 0; e < NES; e++) {
        if (p === (e === TRUMP ? 5 : so[e])) {
          for (let i = 0; i < this.n[e]; i++) {
            this.orderAll[this.order[e][i]] = k;
            k += 1;
          }
        }
      }
    }
    for (let e = 0; e < NES; e++) {
      for (let i = 0; i < this.n[e]; i++) {
        let kk = 0;
        for (let j = i + 1; j < this.n[e]; j++) {
          if (this.opos[e][j] === this.opos[e][i] + 1) {
            this.succ[e][i][kk] = j;
            kk += 1;
          }
        }
        this.nsucc[e][i] = kk;
      }
    }
  }
}

export function cardPoints(c: number): number {
  if (c >= SMALL_JOKER) return 0;
  const r = c % 13;
  if (r === 3) return 5;
  return r === 8 || r === 11 ? 10 : 0;
}

/**
 * Counts of one effective suit in `hand` (card-id indexed), written into `cnt`
 * (suit-index indexed). Returns the total number of cards.
 */
export function suitCounts(
  T: Trump,
  hand: Uint8Array,
  es: number,
  cnt: Int8Array,
): number {
  let total = 0;
  for (let i = 0; i < T.n[es]; i++) {
    cnt[i] = hand[T.order[es][i]];
    total += cnt[i];
  }
  return total;
}

// ------------------------------------------------------ splitting cards into units

interface Path {
  len: number;
  nxt: number;
  m: number[];
}

/**
 * All tractors whose lowest card is `start` (members are suit indices).
 * `width` is deliberately shared across the whole search, as in the reference.
 */
function tractorsFrom(
  T: Trump,
  es: number,
  start: number,
  cnt: Int8Array,
  minw: number,
  minl: number,
  out: Unit[],
  cap: number,
): number {
  let width = cnt[start];
  if (width < minw) return 0;
  let cur: Path[] = [];
  for (let k = 0; k < T.nsucc[es][start]; k++) {
    cur.push({ len: 1, m: [start], nxt: T.succ[es][start][k] });
  }
  let found = 0;
  while (cur.length) {
    const nxt: Path[] = [];
    for (const p0 of cur) {
      const p: Path = { len: p0.len, m: p0.m.slice(), nxt: p0.nxt };
      const c = cnt[p.nxt];
      if (c < 2) continue;
      if (c < width) width = c;
      p.m[p.len] = p.nxt;
      p.len += 1;
      if (width >= minw && p.len >= minl && found < cap) {
        out.push({ w: width, len: p.len, c: p.m.slice(0, p.len) });
        found += 1;
      }
      if (p.len < MAXT) {
        for (let k = 0; k < T.nsucc[es][p.nxt]; k++) {
          if (nxt.length < 16) {
            nxt.push({ len: p.len, m: p.m.slice(), nxt: T.succ[es][p.nxt][k] });
          }
        }
      }
    }
    cur = nxt;
  }
  return found;
}

interface Search {
  cur: Unit[];
  best: Unit[];
  key: number;
  nodes: number;
}

function consider(S: Search): void {
  let key = 0;
  for (const u of S.cur) {
    const k = 2 * u.w * u.len + (u.len > 1 ? 1 : 0);
    if (k > key) key = k;
  }
  if (key >= S.key) {
    S.key = key;
    S.best = S.cur.map((u) => ({ w: u.w, len: u.len, c: u.c.slice() }));
  }
}

function splits(
  T: Trump,
  es: number,
  cnt: Int8Array,
  num: number,
  lo: number,
  S: Search,
): void {
  S.nodes += 1;
  if (S.nodes > 20000) return;
  let card = -1;
  for (let i = lo; i < T.n[es]; i++) {
    if (cnt[i]) {
      card = i;
      break;
    }
  }
  if (card < 0 || S.cur.length >= MAXU) return;
  const starts: Unit[] = [];
  // The smallest tractor is policy-dependent (rules.pyx _splits).
  const n0 = tractorsFrom(
    T,
    es,
    card,
    cnt,
    2 + T.P.width,
    2 + T.P.length,
    starts,
    39,
  );
  let consumed = n0 > 0;
  for (let i = 0; i < n0; i++) {
    for (let j = 0; j < starts[i].len; j++) {
      if (cnt[starts[i].c[j]] !== starts[i].w) consumed = false;
    }
  }
  let n = n0;
  if (!consumed) {
    starts.push({ w: cnt[card], len: 1, c: [card] });
    n += 1;
  }
  for (let i = 0; i < n; i++) {
    if (starts[i].w * starts[i].len === num) {
      S.cur.push(starts[i]);
      consider(S);
      S.cur.pop();
      return;
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < starts[i].len; j++) cnt[starts[i].c[j]] -= starts[i].w;
    S.cur.push(starts[i]);
    splits(T, es, cnt, num - starts[i].w * starts[i].len, starts[i].c[0], S);
    S.cur.pop();
    for (let j = 0; j < starts[i].len; j++) cnt[starts[i].c[j]] += starts[i].w;
  }
}

/** Read a one-suit set of cards as units, preferring the longest single unit. */
export function decompose(
  T: Trump,
  es: number,
  cnt: Int8Array,
  f: Format,
): number {
  let total = 0;
  let distinct = 0;
  let last = 0;
  for (let i = 0; i < T.n[es]; i++) {
    total += cnt[i];
    if (cnt[i]) {
      distinct += 1;
      last = i;
    }
  }
  f.suit = es;
  f.size = total;
  f.nu = 0;
  f.u = [];
  if (total === 0) return 0;
  if (distinct === 1) {
    f.nu = 1;
    f.u = [{ w: cnt[last], len: 1, c: [T.order[es][last]] }];
    return 1;
  }
  const tmp = cnt.slice();
  const S: Search = { cur: [], best: [], key: -1, nodes: 0 };
  splits(T, es, tmp, total, 0, S);
  // The reference lists the last split first, then insertion-sorts by
  // (w * len desc, lowest card asc) while members are still suit indices.
  const units: Unit[] = [];
  for (let i = 0; i < S.best.length; i++) {
    const u = S.best[S.best.length - 1 - i];
    let j = units.length;
    units.push(u);
    while (
      j > 0 &&
      (units[j - 1].w * units[j - 1].len > u.w * u.len ||
        (units[j - 1].w * units[j - 1].len === u.w * u.len &&
          units[j - 1].c[0] > u.c[0]))
    ) {
      units[j] = units[j - 1];
      j -= 1;
    }
    units[j] = u;
  }
  f.nu = units.length;
  f.u = units.map((u) => ({
    w: u.w,
    len: u.len,
    c: u.c.slice(0, u.len).map((ci) => T.order[es][ci]),
  }));
  return f.nu;
}

/**
 * Port of _rainbow_format: one unit per rank, if each comes in four suits.
 * Returns 0 for anything else. `f.u[i].c[0]` is a card id (its rank is c%13).
 */
function rainbowFormat(T: Trump, cards: number[], f: Format): number {
  const count = new Uint8Array(13);
  const suits = new Uint8Array(13);
  const first = new Uint8Array(13);
  for (const c of cards) {
    if (c >= SMALL_JOKER) return 0;
    const r = c % 13;
    if (count[r] === 0 || T.orderAll[c] < T.orderAll[first[r]]) {
      first[r] = c;
    }
    count[r] += 1;
    suits[r] |= 1 << T.es[c];
  }
  f.suit = RAINBOW;
  f.size = cards.length;
  f.nu = 0;
  f.u = [];
  for (let r = 0; r < 13; r++) {
    if (count[r] === 0) continue;
    let s = 0;
    for (let i = 0; i < NES; i++) s += (suits[r] >> i) & 1;
    if (s < 4 || count[r] < T.P.rainbow) return 0;
    f.u.push({ w: count[r], len: 1, c: [first[r]] });
    f.nu += 1;
  }
  return f.nu;
}

/** Format set by a lead; returns 0 when the cards span several suits (unless they form a rainbow). */
export function formatFromPlay(T: Trump, cards: number[], f: Format): number {
  if (cards.length === 0) return 0;
  const es = T.es[cards[0]];
  const cnt = new Int8Array(MAXI);
  for (const c of cards) {
    if (T.es[c] !== es) {
      return T.P.rainbow ? rainbowFormat(T, cards, f) : 0;
    }
    cnt[T.idx[c]] += 1;
  }
  return decompose(T, es, cnt, f);
}

// ------------------------------------------------------------- the matching ladder

const EXACT = 20; // cards in one unit up to which the ladder is complete
const LONGEST = 20000; // steps for units beyond that

/** Integer partitions of n with parts up to `top`, largest parts first. */
function partitions(n: number, top: number): number[][] {
  if (n === 0) return [[]];
  const out: number[][] = [];
  for (let first = Math.min(n, top); first > 0; first--) {
    for (const rest of partitions(n - first, first)) {
      out.push([first, ...rest]);
    }
  }
  return out;
}

const chainsOfCache = new Map<string, number[][][]>();

/**
 * Ways to string groups of these sizes together, longest chains first.
 * Port of _chains_of (follows the reference, dropping arrangements that look
 * the same as an earlier one at every step).
 */
function chainsOf(values: number[]): number[][][] {
  const cacheKey = JSON.stringify(values);
  const cached = chainsOfCache.get(cacheKey);
  if (cached) return cached;
  let out: number[][][];
  if (values.length === 1) {
    out = [[values.slice()]];
  } else {
    const last = values[values.length - 1];
    out = [];
    for (const part of chainsOf(values.slice(0, -1))) {
      for (let i = 0; i < part.length; i++) {
        const arr = part.map((c) => c.slice());
        arr[i] = [...arr[i], last];
        out.push(arr);
      }
      out.push([...part.map((c) => c.slice()), [last]]);
    }
    // Dedupe, preserving first-occurrence order (dict.fromkeys).
    const seen = new Set<string>();
    const dedup: number[][][] = [];
    for (const arr of out) {
      const key = JSON.stringify(arr);
      if (!seen.has(key)) {
        seen.add(key);
        dedup.push(arr);
      }
    }
    // Sort by (-max chain length, number of chains); the sort is stable.
    dedup.sort((a, b) => {
      const la = Math.max(...a.map((c) => c.length));
      const lb = Math.max(...b.map((c) => c.length));
      if (la !== lb) return lb - la;
      return a.length - b.length;
    });
    out = dedup;
  }
  chainsOfCache.set(cacheKey, out);
  return out;
}

/** Distinct permutations of a descending tuple, in descending order. */
function perms(values: number[]): number[][] {
  if (values.length === 0) return [[]];
  const out: number[][] = [];
  for (let i = 0; i < values.length; i++) {
    if (i && values[i - 1] === values[i]) continue;
    const rest = [...values.slice(0, i), ...values.slice(i + 1)];
    for (const p of perms(rest)) {
      out.push([values[i], ...p]);
    }
  }
  return out;
}

/** Lexicographic comparison of two number tuples, as Python compares tuples. */
function tupleCmp(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

const simplerCache = new Map<string, number[][][]>();

/**
 * Every way to structure the cards of one unit that ranks below the unit
 * itself, hardest to satisfy first. Port of _simpler(width, length): partitions
 * are capped at the unit width, and beyond EXACT cards the enumeration degrades
 * as in the reference.
 */
function simpler(width: number, length: number): number[][][] {
  const cacheKey = width + "," + length;
  const cached = simplerCache.get(cacheKey);
  if (cached) return cached;
  const unit = new Array(length).fill(width); // (width,) * length
  const num = width * length;
  const seen = new Map<string, number[][]>();
  for (const part of partitions(num, width)) {
    const big = part.filter((v) => v > 1);
    const ones: number[][] = [];
    for (let i = 0; i < part.length - big.length; i++) ones.push([1]);
    if (big.length === 0) {
      const key = JSON.stringify(ones);
      if (!seen.has(key)) seen.set(key, ones);
      continue;
    }
    let arrangements: number[][][];
    if (num <= EXACT) {
      arrangements = chainsOf(big);
    } else if (seen.size >= LONGEST) {
      continue;
    } else if (big[0] === big[big.length - 1]) {
      arrangements = partitions(big.length, big.length).map((chain) =>
        chain.map((k) => big.slice(0, k)),
      );
    } else {
      arrangements = [big.map((v) => [v])];
    }
    for (const groups of arrangements) {
      let options: number[][][];
      if (groups.every((g) => g[0] === g[g.length - 1])) {
        options = [groups];
      } else {
        options = [[]];
        for (const g of groups) {
          const gp = perms(g);
          const next: number[][][] = [];
          for (const o of options) {
            for (const p of gp) next.push([...o, p]);
          }
          options = next;
        }
      }
      for (const option of options) {
        const all = [...option, ...ones].sort((a, b) => tupleCmp(b, a));
        const key = JSON.stringify(all);
        if (!seen.has(key)) seen.set(key, all);
      }
    }
  }
  const order = Array.from(seen.values());
  // Tractors of singles, which a house rule allows, have nothing simpler.
  const idx = order.findIndex(
    (req) => req.length === 1 && tupleCmp(req[0], unit) === 0,
  );
  const out = idx >= 0 ? order.slice(idx + 1) : [];
  simplerCache.set(cacheKey, out);
  return out;
}

const ladderCache = new Map<string, number[][][]>();

/**
 * Requirements a follower must try, in order, for a lead with these units.
 * With tractorsOnly, units that are no tractors never ask for one.
 * Port of _ladder(shape, tractors_only).
 */
function ladder(shape: number[][], tractorsOnly: boolean): number[][][] {
  const cacheKey = JSON.stringify(shape) + "|" + (tractorsOnly ? 1 : 0);
  const cached = ladderCache.get(cacheKey);
  if (cached) return cached;
  const pending: number[][][][] = shape.map((unit) =>
    simpler(unit[0], unit.length).slice().reverse(),
  );
  const current: number[][][] = shape.map((unit) => [unit.slice()]);
  const result: number[][][] = [shape.map((u) => u.slice())];
  const index = shape.map((_, i) => i);
  for (;;) {
    // Stable sort by pending length, descending (Python's sort is stable).
    index.sort((a, b) => pending[b].length - pending[a].length);
    const i = index[0];
    if (pending[i].length === 0) break;
    current[i] = pending[i].pop()!;
    if (
      tractorsOnly &&
      index.some(
        (j) => shape[j].length === 1 && current[j].some((g) => g.length > 1),
      )
    ) {
      continue;
    }
    const groups: number[][] = [];
    for (const j of index) groups.push(...current[j]);
    groups.sort((a, b) => tupleCmp(b, a));
    result.push(groups);
  }
  ladderCache.set(cacheKey, result);
  return result;
}

export interface Req {
  nadj: number;
  alen: number[]; // [8]
  aw: number[][]; // [8][MAXT]
  nt: number[]; // [MAXD + 1]: identical groups of w cards that must be shown
  /** The same with chains taken apart (rules.pxd Req.flat). */
  flat: number[]; // [MAXD + 1]
  /** First later step whose `flat` differs (rules.pxd Req.next). */
  next: number;
}

export interface ReqList {
  r: Req[];
}

function flatEqual(a: number[], b: number[]): boolean {
  for (let i = 0; i <= MAXD; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function buildReqs(shape: number[][], tractorsOnly: boolean): ReqList {
  const ladderReqs = ladder(shape, tractorsOnly).filter(
    (req) =>
      req.filter((g) => g.length > 1).length <= 8 &&
      req.every((g) => g.length <= MAXT),
  );
  const out: ReqList = { r: [] };
  for (const req of ladderReqs) {
    const r: Req = {
      nadj: 0,
      alen: new Array(8).fill(0),
      aw: Array.from({ length: 8 }, () => new Array(MAXT).fill(0)),
      nt: new Array(MAXD + 1).fill(0),
      flat: new Array(MAXD + 1).fill(0),
      next: 0,
    };
    for (const group of req) {
      if (group.length > 1) {
        r.alen[r.nadj] = group.length;
        for (let k = 0; k < group.length; k++) r.aw[r.nadj][k] = group[k];
        r.nadj += 1;
      } else {
        r.nt[group[0]] += 1;
      }
      for (const w of group) r.flat[w] += 1;
    }
    out.r.push(r);
  }
  for (let i = out.r.length - 1; i >= 0; i--) {
    out.r[i].next = i + 1;
    if (i + 1 < out.r.length && flatEqual(out.r[i].flat, out.r[i + 1].flat)) {
      out.r[i].next = out.r[i + 1].next;
    }
  }
  return out;
}

const reqCache = new Map<string, ReqList>();

/**
 * The ladder of requirements for a lead format, hardest rung first. Port of
 * requirements(cache, T, f): policy-aware (tractors_only when longer tuples or
 * tractors are protected).
 */
export function requirements(T: Trump, f: Format): ReqList {
  const tractorsOnly =
    T.P.protect === PROTECT_TRACTORS || T.P.protect === PROTECT_BOTH;
  const shape: number[][] = [];
  for (let i = 0; i < f.nu; i++) {
    const group: number[] = [];
    for (let k = 0; k < f.u[i].len; k++) group.push(f.u[i].w);
    shape.push(group);
  }
  const key = JSON.stringify(shape) + "|" + (tractorsOnly ? 1 : 0);
  let out = reqCache.get(key);
  if (!out) {
    out = buildReqs(shape, tractorsOnly);
    reqCache.set(key, out);
  }
  return out;
}

// ---------------------------------------------------------------- matching and legality

/**
 * Whether `left` groups of w cards and the narrower ones in nt fit piles;
 * c[k] is the number of piles of size k. Port of _pack.
 */
function pack(
  c: number[],
  nt: number[],
  w: number,
  left: number,
  nodes: { n: number },
): boolean {
  nodes.n += 1;
  if (nodes.n > 5000) return false;
  while (left === 0) {
    w -= 1;
    if (w < 2) return true;
    left = nt[w];
  }
  for (let have = w; have <= MAXD; have++) {
    if (c[have]) {
      c[have] -= 1;
      c[have - w] += 1;
      if (pack(c, nt, w, left - 1, nodes)) return true;
      c[have] += 1;
      c[have - w] -= 1;
    }
  }
  return false;
}

/** Port of _tuples_fit: whether the groups in nt fit the piles in cnt. */
function tuplesFit(n: number, cnt: Int8Array, nt: number[]): boolean {
  // Taking each wide group from the tightest pile that holds it is optimal for
  // piles of up to four cards. Larger ones may need a second look.
  const c = new Array(MAXD + 1).fill(0);
  const whole = new Array(MAXD + 1).fill(0);
  let top = 0;
  const nodes = { n: 0 };
  for (let i = 0; i < n; i++) {
    if (cnt[i] > 0) {
      c[cnt[i]] += 1;
      if (cnt[i] > top) top = cnt[i];
    }
  }
  for (let w = MAXD; w > top; w--) {
    if (nt[w]) return false;
  }
  if (top > 4) {
    for (let i = 0; i <= MAXD; i++) whole[i] = c[i];
  }
  for (let w = top; w >= 2; w--) {
    let need = nt[w];
    if (need === 0) continue;
    for (let have = w; have <= top; have++) {
      while (need && c[have]) {
        c[have] -= 1;
        c[have - w] += 1;
        need -= 1;
      }
    }
    // What is left of a pile may hold more of the same.
    for (let have = w; have <= top; have++) {
      while (need && c[have]) {
        c[have] -= 1;
        c[have - w] += 1;
        need -= 1;
      }
    }
    if (need) {
      return top > 4 && pack(whole, nt, MAXD + 1, 0, nodes);
    }
  }
  return true;
}

/** Port of _tuples_exact: every group, singles too, must be all copies of its card. */
function tuplesExact(n: number, cnt: Int8Array, nt: number[]): boolean {
  const c = new Array(MAXD + 1).fill(0);
  for (let i = 0; i < n; i++) c[cnt[i]] += 1;
  for (let w = 1; w <= MAXD; w++) {
    if (c[w] < nt[w]) return false;
  }
  return true;
}

function chain(
  T: Trump,
  es: number,
  cnt: Int8Array,
  r: Req,
  k: number,
  j: number,
  at: number,
  exact: boolean,
): boolean {
  const w = r.aw[k][j];
  if (cnt[at] < w || (exact && cnt[at] !== w)) return false;
  cnt[at] -= w;
  let ok = false;
  if (j + 1 === r.alen[k]) {
    ok = matchAdj(T, es, cnt, r, k + 1, exact);
  } else {
    for (let s = 0; s < T.nsucc[es][at]; s++) {
      if (chain(T, es, cnt, r, k, j + 1, T.succ[es][at][s], exact)) {
        ok = true;
        break;
      }
    }
  }
  cnt[at] += w;
  return ok;
}

function matchAdj(
  T: Trump,
  es: number,
  cnt: Int8Array,
  r: Req,
  k: number,
  exact: boolean,
): boolean {
  if (k === r.nadj) {
    if (exact) return tuplesExact(T.n[es], cnt, r.nt);
    return tuplesFit(T.n[es], cnt, r.nt);
  }
  for (let i = 0; i < T.n[es]; i++) {
    if (cnt[i] >= r.aw[k][0] && chain(T, es, cnt, r, k, 0, i, exact)) {
      return true;
    }
  }
  return false;
}

export function canMatch(
  T: Trump,
  es: number,
  cnt: Int8Array,
  r: Req,
): boolean {
  return matchAdj(T, es, cnt, r, 0, false);
}

/**
 * The hardest rung of the ladder that these cards can meet. A play is drawn
 * from the hand, so if it met a harder rung the hand would too. Port of
 * binding_req (skips rungs whose groups do not even fit without adjacency).
 */
export function bindingReq(
  T: Trump,
  es: number,
  cnt: Int8Array,
  f: Format,
): Req {
  const L = requirements(T, f);
  let i = 0;
  while (i < L.r.length) {
    if (matchAdj(T, es, cnt, L.r[i], 0, false)) return L.r[i];
    if (L.r[i].nadj && tuplesFit(T.n[es], cnt, L.r[i].flat)) {
      i += 1;
    } else {
      i = L.r[i].next;
    }
  }
  return L.r[L.r.length - 1];
}

/**
 * The hardest rung that these cards can meet with whole piles only, or else
 * the last. Port of whole_req.
 */
export function wholeReq(T: Trump, es: number, cnt: Int8Array, f: Format): Req {
  const L = requirements(T, f);
  let i = 0;
  while (i < L.r.length) {
    if (matchAdj(T, es, cnt, L.r[i], 0, true)) return L.r[i];
    if (L.r[i].nadj && tuplesExact(T.n[es], cnt, L.r[i].flat)) {
      i += 1;
    } else {
      i = L.r[i].next;
    }
  }
  return L.r[L.r.length - 1];
}

/** Whether a play splits longer tuples although the hand has the ones asked for. */
function dodges(
  T: Trump,
  es: number,
  mine: Int8Array,
  cnt: Int8Array,
  r: Req,
): boolean {
  for (let w = 2; w <= MAXD; w++) {
    let need = r.nt[w];
    if (need === 0) continue;
    let left = 0;
    for (let i = 0; i < T.n[es]; i++) {
      if (mine[i] === w) need -= 1;
      if (cnt[i] - mine[i] === w) left += 1;
    }
    if (need > 0 && left >= need) return true;
  }
  return false;
}

/**
 * Whether `mine` out of `cnt` follows when tuples longer than those led are
 * protected. Port of _protected_ok.
 */
function protectedOk(
  T: Trump,
  es: number,
  mine: Int8Array,
  cnt: Int8Array,
  f: Format,
): boolean {
  const L = requirements(T, f);
  let i = 0;
  while (i < L.r.length) {
    const r = L.r[i];
    if (matchAdj(T, es, mine, r, 0, false)) {
      return !dodges(T, es, mine, cnt, r);
    }
    if (matchAdj(T, es, cnt, r, 0, true)) return false;
    if (
      r.nadj &&
      (tuplesFit(T.n[es], mine, r.flat) || tuplesExact(T.n[es], cnt, r.flat))
    ) {
      i += 1;
    } else {
      i = r.next;
    }
  }
  return true;
}

function holds(hand: Uint8Array, cards: number[]): boolean {
  const have = hand.slice();
  for (const c of cards) {
    if (c >= NCARD || have[c] === 0) return false;
    have[c] -= 1;
  }
  return true;
}

/** Port of is_bomb: four or more identical cards, when the house allows bombs. */
export function isBomb(T: Trump, cards: number[]): boolean {
  if (!T.P.bombs || cards.length < 4) return false;
  for (let i = 1; i < cards.length; i++) {
    if (cards[i] !== cards[0]) return false;
  }
  return true;
}

function splitRanks(have: Uint8Array, f: Format, k: number): boolean {
  if (k === f.nu) return true;
  for (let r = 0; r < 13; r++) {
    if (have[r] >= f.u[k].w) {
      have[r] -= f.u[k].w;
      if (splitRanks(have, f, k + 1)) {
        have[r] += f.u[k].w;
        return true;
      }
      have[r] += f.u[k].w;
    }
  }
  return false;
}

/**
 * Whether these card counts have as many of one rank as each unit of a
 * rainbow. Port of rainbow_fits.
 */
export function rainbowFits(cards: Uint8Array, f: Format): boolean {
  const have = new Uint8Array(13);
  for (let c = 0; c < SMALL_JOKER; c++) have[c % 13] += cards[c];
  return splitRanks(have, f, 0);
}

export function isLegalFollow(
  T: Trump,
  hand: Uint8Array,
  f: Format,
  cards: number[],
): boolean {
  if (cards.length !== f.size || !holds(hand, cards)) return false;
  const cnt = new Int8Array(MAXI);
  if (f.suit === RAINBOW) {
    const shown = new Uint8Array(NCARD);
    for (const c of cards) shown[c] += 1;
    return rainbowFits(shown, f) || !rainbowFits(hand, f);
  }
  if (isBomb(T, cards)) {
    const i = T.es[cards[0]];
    if (
      T.P.bombs === 1 ||
      i === f.suit ||
      i === TRUMP ||
      suitCounts(T, hand, f.suit, cnt) === 0
    ) {
      return true;
    }
  }
  const mine = new Int8Array(MAXI);
  let inSuit = 0;
  for (const c of cards) {
    if (T.es[c] === f.suit) {
      mine[T.idx[c]] += 1;
      inSuit += 1;
    }
  }
  const have = suitCounts(T, hand, f.suit, cnt);
  if (inSuit < f.size) return inSuit === have;
  if (f.size === 1 || have === f.size || T.P.protect === PROTECT_ALL) {
    return true;
  }
  if (T.P.protect === PROTECT_LONGER || T.P.protect === PROTECT_BOTH) {
    return protectedOk(T, f.suit, mine, cnt, f);
  }
  return canMatch(T, f.suit, mine, bindingReq(T, f.suit, cnt, f));
}

export function isLegalLead(
  T: Trump,
  hand: Uint8Array,
  cards: number[],
): boolean {
  if (cards.length === 0 || !holds(hand, cards)) return false;
  for (let i = 1; i < cards.length; i++) {
    if (T.es[cards[i]] !== T.es[cards[0]]) {
      // Multi-suit leads are allowed only as valid rainbows.
      return T.P.rainbow > 0 && rainbowFormat(T, cards, emptyFormat()) > 0;
    }
  }
  return true;
}

// ------------------------------------------------------------------------- winning

/** Port of the Matcher struct: state for the beats() search. */
class Matcher {
  T: Trump;
  f: Format;
  win: Format;
  out: Format;
  es: number;
  outranks = false; // trump play over a plain-suit winner
  ns = 0; // units of the same shape form a group
  group: number[][]; // [MAXU+1][MAXU]
  size: number[]; // [MAXU+1]
  cnt: Int8Array; // [MAXI]
  nodes = 0;

  constructor(T: Trump, f: Format, win: Format, out: Format, es: number) {
    this.T = T;
    this.f = f;
    this.win = win;
    this.out = out;
    this.es = es;
    this.group = Array.from({ length: MAXU + 1 }, () =>
      new Array(MAXU).fill(0),
    );
    this.size = new Array(MAXU + 1).fill(0);
    this.cnt = new Int8Array(MAXI);
  }
}

/** How unit u of the play compares with its counterpart: positive, zero or negative. */
function versus(M: Matcher, u: number): number {
  if (M.outranks) return 1;
  return M.T.pos[M.out.u[u].c[0]] - M.T.pos[M.win.u[u].c[0]];
}

function top(T: Trump, f: Format): number {
  let t = -1;
  for (let i = 0; i < f.nu; i++) {
    t = Math.max(t, T.pos[f.u[i].c[f.u[i].len - 1]]);
  }
  return t;
}

/** Compare a complete match with the winner, by whichever rule is in force. */
function defeats(M: Matcher): boolean {
  if (M.T.P.throw_win === 0) return true; // matchGroup checked each unit
  if (M.T.P.throw_win === 1) {
    return M.outranks || top(M.T, M.out) > top(M.T, M.win);
  }
  // The longest units that differ decide. Singles count only if there is nothing else.
  let best = 0;
  let sign = 0;
  let widest = 0;
  for (let i = 0; i < M.f.nu; i++) {
    widest = Math.max(widest, M.f.u[i].w * M.f.u[i].len);
  }
  for (let i = 0; i < M.f.nu; i++) {
    const size = M.f.u[i].w * M.f.u[i].len;
    if (size <= best || (size === 1 && widest > 1)) continue;
    const v = versus(M, i);
    if (v) {
      best = size;
      sign = v;
    }
  }
  return sign > 0;
}

function groupDone(M: Matcher, k: number): boolean {
  if (M.T.P.throw_win === 0) {
    for (let i = 0; i < M.size[k]; i++) {
      if (versus(M, M.group[k][i]) <= 0) return false;
    }
  }
  return matchGroup(M, k + 1);
}

/**
 * Assign the play's cards to the units of the lead, group by group. Units are
 * filled in the order in which the reference searches, because the first match
 * that wins is the one that later plays have to beat: narrow units before wide
 * ones, and high cards before low ones. Port of _match_group.
 */
function matchGroup(M: Matcher, k: number): boolean {
  const card = new Array(MAXI).fill(0);
  const most = new Array(MAXI).fill(0);
  const cur = new Array(MAXI).fill(0);
  let n = 0;
  M.nodes += 1;
  if (M.nodes > 100000) return false;
  if (k === M.ns) return defeats(M);
  const w = M.f.u[M.group[k][0]].w;
  if (M.f.u[M.group[k][0]].len > 1) return matchRuns(M, k, 0);
  for (let i = M.T.n[M.es] - 1; i >= 0; i--) {
    if (M.cnt[i] >= w) {
      card[n] = i;
      most[n] = Math.floor(M.cnt[i] / w);
      cur[n] = 0;
      n += 1;
    }
  }
  let left = M.size[k];
  for (let i = 0; i < n; i++) {
    // start with the highest cards
    cur[i] = Math.min(left, most[i]);
    left -= cur[i];
  }
  if (left) return false;
  for (;;) {
    let at = 0;
    for (let i = 0; i < n; i++) {
      M.cnt[card[i]] -= cur[i] * w;
      for (let j = 0; j < cur[i]; j++) {
        M.out.u[M.group[k][at]].c[0] = M.T.order[M.es][card[i]];
        at += 1;
      }
    }
    const ok = groupDone(M, k);
    for (let i = 0; i < n; i++) M.cnt[card[i]] += cur[i] * w;
    if (ok) return true;
    // Move one group from the highest card in use to the next one with room.
    let i = 0;
    while (cur[i] === 0) i += 1;
    left = cur[i];
    cur[i] = 0;
    for (;;) {
      i += 1;
      if (i >= n) return false;
      if (cur[i] < most[i]) break;
      left += cur[i];
      cur[i] = 0;
    }
    cur[i] += 1;
    left -= 1;
    i = 0;
    while (left) {
      cur[i] = Math.min(left, most[i]);
      left -= cur[i];
      i += 1;
    }
  }
}

/** Choose the j-th tractor of group k, none higher than the one before it. */
function matchRuns(M: Matcher, k: number, j: number): boolean {
  let hi = M.T.n[M.es] - 1;
  if (j === M.size[k]) return groupDone(M, k);
  if (j) hi = M.T.idx[M.out.u[M.group[k][j - 1]].c[0]];
  for (let i = hi; i >= 0; i--) {
    if (matchRun(M, k, j, 0, i, j > 0 && i === hi)) return true;
  }
  return false;
}

/** `tied`: so far this tractor has the same cards as the previous one. */
function matchRun(
  M: Matcher,
  k: number,
  j: number,
  m: number,
  at: number,
  tied: boolean,
): boolean {
  const u = M.group[k][j];
  const w = M.f.u[u].w;
  let before = 99;
  let ok = false;
  if (M.cnt[at] < w) return false;
  M.cnt[at] -= w;
  M.out.u[u].c[m] = M.T.order[M.es][at];
  if (m + 1 === M.f.u[u].len) {
    ok = matchRuns(M, k, j + 1);
  } else {
    if (tied) before = M.T.idx[M.out.u[M.group[k][j - 1]].c[m + 1]];
    for (let s = M.T.nsucc[M.es][at] - 1; s >= 0; s--) {
      const nxt = M.T.succ[M.es][at][s];
      if (
        nxt <= before &&
        matchRun(M, k, j, m + 1, nxt, tied && nxt === before)
      ) {
        ok = true;
        break;
      }
    }
  }
  M.cnt[at] += w;
  return ok;
}

/**
 * The ranks a play answers a rainbow with, highest first; nu = 0 if it does
 * not. Port of _rainbow_ranks. `out.u[i].c[0]` is a rank 0..12, not a card id.
 */
function rainbowRanks(f: Format, cards: number[], out: Format): void {
  const have = new Uint8Array(13);
  const sizes = new Uint8Array(MAXU);
  for (const c of cards) {
    if (c < SMALL_JOKER) have[c % 13] += 1;
  }
  for (let i = 0; i < f.nu; i++) {
    const w = f.u[i].w;
    let j = i;
    while (j > 0 && sizes[j - 1] < w) {
      sizes[j] = sizes[j - 1];
      j -= 1;
    }
    sizes[j] = w;
  }
  out.suit = RAINBOW;
  out.size = cards.length;
  out.nu = 0;
  const us: Unit[] = [];
  for (let i = 0; i < f.nu; i++) us.push({ w: 0, len: 1, c: [0] });
  for (let i = 0; i < f.nu; i++) {
    let r = 12;
    while (r >= 0 && have[r] < sizes[i]) r -= 1;
    if (r < 0) {
      out.nu = 0;
      out.u = [];
      return;
    }
    have[r] -= sizes[i];
    let j = i;
    while (j > 0 && us[j - 1].c[0] < r) {
      us[j] = us[j - 1];
      j -= 1;
    }
    us[j] = { w: sizes[i], len: 1, c: [r] };
    out.nu += 1;
  }
  out.u = us.slice(0, out.nu);
}

/** The winning units right after a lead. Port of set_winner. */
export function setWinner(f: Format, cards: number[], win: Format): void {
  if (f.suit === RAINBOW) {
    rainbowRanks(f, cards, win);
  } else {
    win.suit = f.suit;
    win.size = f.size;
    win.nu = f.nu;
    win.u = f.u.map((u) => ({ w: u.w, len: u.len, c: u.c.slice() }));
  }
}

/**
 * Whether `cards` takes the trick from `win`; fills `out` with the winning
 * units. Port of beats: bombs and rainbows first, then every unit has to beat
 * its counterpart, in the led suit or in trump.
 */
export function beats(
  T: Trump,
  f: Format,
  win: Format,
  cards: number[],
  out: Format,
): boolean {
  const es = T.es[cards[0]];
  if (cards.length !== f.size) return false;
  if (f.suit === RAINBOW) {
    rainbowRanks(f, cards, out);
    for (let i = 0; i < out.nu; i++) {
      if (out.u[i].c[0] !== win.u[i].c[0]) {
        return out.u[i].c[0] > win.u[i].c[0];
      }
    }
    return false;
  }
  const bombed =
    T.P.bombs !== 0 && win.nu === 1 && win.u[0].len === 1 && win.u[0].w >= 4;
  if (isBomb(T, cards)) {
    if (bombed && T.es[win.u[0].c[0]] === es) {
      if (T.pos[cards[0]] <= T.pos[win.u[0].c[0]]) return false;
    } else if (bombed && T.orderAll[cards[0]] < T.orderAll[win.u[0].c[0]]) {
      return false;
    }
    out.suit = es;
    out.size = cards.length;
    out.nu = 1;
    out.u = [{ w: cards.length, len: 1, c: [cards[0]] }];
    return true;
  }
  if (
    bombed ||
    (es !== f.suit && es !== TRUMP) ||
    (win.suit === TRUMP && es !== TRUMP)
  ) {
    return false;
  }
  for (let i = 1; i < cards.length; i++) {
    if (T.es[cards[i]] !== es) return false;
  }
  const outranks = es === TRUMP && win.suit !== TRUMP;
  if (f.nu === 1 && f.u[0].len === 1) {
    for (let i = 1; i < cards.length; i++) {
      if (cards[i] !== cards[0]) return false;
    }
    if (!outranks && T.pos[cards[0]] <= T.pos[win.u[0].c[0]]) return false;
    out.suit = es;
    out.size = f.size;
    out.nu = 1;
    out.u = [{ w: f.size, len: 1, c: [cards[0]] }];
    return true;
  }
  const M = new Matcher(T, f, win, out, es);
  M.outranks = outranks;
  for (const c of cards) M.cnt[T.idx[c]] += 1;
  // Most discards fail here: too few groups of some width.
  for (let i = 0; i < f.nu; i++) {
    if (f.u[i].w > 1) {
      let need = 0;
      for (let j = 0; j < f.nu; j++) {
        if (f.u[j].w >= f.u[i].w) need += f.u[j].len;
      }
      let room = 0;
      for (let j = 0; j < T.n[es]; j++) {
        room += Math.floor(M.cnt[j] / f.u[i].w);
      }
      if (room < need) return false;
    }
  }
  out.suit = es;
  out.size = f.size;
  out.nu = f.nu;
  out.u = [];
  for (let i = 0; i < f.nu; i++) {
    out.u.push({
      w: f.u[i].w,
      len: f.u[i].len,
      c: new Array(f.u[i].len).fill(0),
    });
    let k = 0;
    while (k < M.ns) {
      const u = M.group[k][0];
      if (f.u[u].w === f.u[i].w && f.u[u].len === f.u[i].len) break;
      k += 1;
    }
    if (k < M.ns) {
      M.group[k][M.size[k]] = i;
      M.size[k] += 1;
      continue;
    }
    // A new shape. Keep them in order: by width, then by length.
    while (k > 0) {
      const v = M.group[k - 1][0];
      if (
        f.u[v].w < f.u[i].w ||
        (f.u[v].w === f.u[i].w && f.u[v].len < f.u[i].len)
      ) {
        break;
      }
      M.size[k] = M.size[k - 1];
      for (let x = 0; x < M.size[k]; x++) M.group[k][x] = M.group[k - 1][x];
      k -= 1;
    }
    M.group[k][0] = i;
    M.size[k] = 1;
    M.ns += 1;
  }
  return matchGroup(M, 0);
}

/** Whether a player holding `cnt` in this suit can beat one unit of a throw. */
export function unitBeatable(
  T: Trump,
  es: number,
  cnt: Int8Array,
  u: Unit,
): boolean {
  if (u.len === 1) {
    for (let i = T.n[es] - 1; i >= 0; i--) {
      if (T.opos[es][i] <= T.pos[u.c[0]]) return false;
      if (cnt[i] >= u.w) return true;
    }
    return false;
  }
  const found: Unit[] = [];
  for (let i = T.idx[u.c[1]]; i < T.n[es]; i++) {
    if (cnt[i] && tractorsFrom(T, es, i, cnt, u.w, u.len, found, 1) > 0) {
      return true;
    }
  }
  return false;
}

/**
 * The first unit of a lead that a player holding `cards` (card counts) can
 * beat, or -1. Port of beatable.
 */
export function beatable(T: Trump, cards: Uint8Array, f: Format): number {
  const cnt = new Int8Array(MAXI);
  if (f.suit === RAINBOW) {
    const have = new Uint8Array(13);
    for (let c = 0; c < SMALL_JOKER; c++) have[c % 13] += cards[c];
    for (let i = 0; i < f.nu; i++) {
      for (let r = (f.u[i].c[0] % 13) + 1; r < 13; r++) {
        if (have[r] >= f.u[i].w) return i;
      }
    }
    return -1;
  }
  if (suitCounts(T, cards, f.suit, cnt) === 0) return -1;
  for (let i = 0; i < f.nu; i++) {
    if (unitBeatable(T, f.suit, cnt, f.u[i])) return i;
  }
  return -1;
}
