/**
 * Card ordering, trick formats and move legality — an exact TypeScript port of
 * shengji_bot/engine/rules.pyx from https://github.com/cosmaticdev/Shengji-Bot
 * (itself a Cython port of rbtying/shengji mechanics, MIT licensed).
 *
 * Cards are integers: suit * 13 + rank with suits spades, hearts, diamonds,
 * clubs (0..3) and ranks 0 (two) .. 12 (ace); 52 is the small joker and 53 the
 * big joker.
 */

import { Policy, defaultPolicy } from "./house";

export const NCARD = 54;
export const SMALL_JOKER = 52;
export const BIG_JOKER = 53;
export const TRUMP = 4; // effective-suit index of the trump suit
export const NES = 5; // number of effective suits
export const MAXD = 16; // decks
export const MAXN = 16; // players
export const MAXP = 64; // cards in one play
export const MAXU = 32; // units in one play
export const MAXI = 18; // distinct cards in one effective suit
export const MAXT = 16; // longest tractor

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
    if (!Number.isInteger(rank) || rank < 0 || rank >= 13) {
      throw new Error("rank must be 0..12");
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
    for (let e = 0; e < NES; e++) {
      for (let i = 0; i < this.n[e]; i++) {
        let k = 0;
        for (let j = i + 1; j < this.n[e]; j++) {
          if (this.opos[e][j] === this.opos[e][i] + 1) {
            this.succ[e][i][k] = j;
            k += 1;
          }
        }
        this.nsucc[e][i] = k;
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
  const n0 = tractorsFrom(T, es, card, cnt, 2, 2, starts, 39);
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

/** Format set by a lead; returns 0 when the cards span several suits. */
export function formatFromPlay(T: Trump, cards: number[], f: Format): number {
  if (cards.length === 0) return 0;
  const es = T.es[cards[0]];
  const cnt = new Int8Array(MAXI);
  for (const c of cards) {
    if (T.es[c] !== es) return 0;
    cnt[T.idx[c]] += 1;
  }
  return decompose(T, es, cnt, f);
}

// ------------------------------------------------------------- the matching ladder

function partitions(n: number, top?: number): number[][] {
  const t = top === undefined ? n : top;
  if (n === 0) return [[]];
  const out: number[][] = [];
  for (let first = Math.min(n, t); first > 0; first--) {
    for (const rest of partitions(n - first, first)) {
      out.push([first, ...rest]);
    }
  }
  return out;
}

const assignmentsCache = new Map<number, number[][][]>();

/** Ways to chain n groups into adjacent runs, longest chains first. */
function assignments(n: number): number[][][] {
  const cached = assignmentsCache.get(n);
  if (cached) return cached;
  let out: number[][][];
  if (n === 1) {
    out = [[[0]]];
  } else {
    out = [];
    for (const part of assignments(n - 1)) {
      for (let i = 0; i < part.length; i++) {
        out.push(part.map((p, j) => (i === j ? [...p, n - 1] : p)));
      }
      out.push([...part, [n - 1]]);
    }
    out.sort((a, b) => {
      const la = Math.max(...a.map((c) => c.length));
      const lb = Math.max(...b.map((c) => c.length));
      if (la !== lb) return lb - la;
      return a.length - b.length;
    });
  }
  assignmentsCache.set(n, out);
  return out;
}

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

const fullOrderingCache = new Map<number, number[][][]>();

/** Every way to structure `num` cards, hardest to satisfy first. */
function fullOrdering(num: number): number[][][] {
  const cached = fullOrderingCache.get(num);
  if (cached) return cached;
  const seen = new Map<string, number[][]>();
  for (const part of partitions(num)) {
    const big = part.filter((v) => v > 1);
    const ones: number[][] = [];
    for (let i = 0; i < part.length - big.length; i++) ones.push([1]);
    // Groups wider than MAXD identical cards cannot exist.
    if (big.length && big[0] > MAXD) continue;
    if (!big.length) {
      const key = JSON.stringify(ones);
      if (!seen.has(key)) seen.set(key, ones);
      continue;
    }
    for (const chains of assignments(big.length)) {
      const groups = chains.map((c) => c.map((i) => big[i]));
      let options: number[][][];
      if (groups.every((g) => new Set(g).size === 1)) {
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
  const out = Array.from(seen.values());
  fullOrderingCache.set(num, out);
  return out;
}

const ladderCache = new Map<string, number[][][]>();

/** Requirements a follower must try, in order, for a lead with these units. */
function ladder(shape: number[][]): number[][][] {
  const cacheKey = JSON.stringify(shape);
  const cached = ladderCache.get(cacheKey);
  if (cached) return cached;
  const pending: number[][][][] = [];
  for (const unit of shape) {
    let order =
      unit[0] <= MAXD ? fullOrdering(unit.reduce((a, b) => a + b, 0)) : [];
    const idx = order.findIndex(
      (req) => req.length === 1 && tupleCmp(req[0], unit) === 0,
    );
    if (idx >= 0) order = order.slice(idx + 1);
    pending.push([...order].reverse());
  }
  const current: number[][][] = shape.map((unit) => [unit]);
  const result: number[][][] = [shape.map((u) => u.slice())];
  const index = shape.map((_, i) => i);
  for (;;) {
    // Stable sort by pending length, descending (Python's sort is stable).
    index.sort((a, b) => pending[b].length - pending[a].length);
    const i = index[0];
    if (pending[i].length === 0) break;
    current[i] = pending[i].pop()!;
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
  nt: number[]; // [MAXD + 1]
}

export interface ReqList {
  r: Req[];
}

function buildReqs(shape: number[][]): ReqList {
  const ladderReqs = ladder(shape).filter(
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
    };
    for (const group of req) {
      if (group.length > 1) {
        r.alen[r.nadj] = group.length;
        for (let k = 0; k < group.length; k++) r.aw[r.nadj][k] = group[k];
        r.nadj += 1;
      } else {
        r.nt[group[0]] += 1;
      }
    }
    out.r.push(r);
  }
  return out;
}

const reqCache = new Map<string, ReqList>();

/** The ladder of requirements for a lead format, hardest rung first. */
export function requirements(f: Format): ReqList {
  const shape: number[][] = [];
  for (let i = 0; i < f.nu; i++) {
    const group: number[] = [];
    for (let k = 0; k < f.u[i].len; k++) group.push(f.u[i].w);
    shape.push(group);
  }
  const key = JSON.stringify(shape);
  let out = reqCache.get(key);
  if (!out) {
    out = buildReqs(shape);
    reqCache.set(key, out);
  }
  return out;
}

// ---------------------------------------------------------------- matching and legality

function tuplesFit(n: number, cnt: Int8Array, r: Req): boolean {
  const c = new Array(MAXD + 1).fill(0);
  for (let i = 0; i < n; i++) {
    if (cnt[i] > 0) c[cnt[i]] += 1;
  }
  for (let w = MAXD; w >= 2; w--) {
    let need = r.nt[w];
    if (need === 0) continue;
    for (let have = w; have <= MAXD; have++) {
      while (need && c[have]) {
        c[have] -= 1;
        c[have - w] += 1;
        need -= 1;
      }
    }
    // A pile of four holds two pairs; the leftovers were pushed back above.
    while (need && w === 2 && c[2]) {
      c[2] -= 1;
      need -= 1;
    }
    if (need) return false;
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
): boolean {
  const w = r.aw[k][j];
  if (cnt[at] < w) return false;
  cnt[at] -= w;
  let ok = false;
  if (j + 1 === r.alen[k]) {
    ok = matchAdj(T, es, cnt, r, k + 1);
  } else {
    for (let s = 0; s < T.nsucc[es][at]; s++) {
      if (chain(T, es, cnt, r, k, j + 1, T.succ[es][at][s])) {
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
): boolean {
  if (k === r.nadj) return tuplesFit(T.n[es], cnt, r);
  for (let i = 0; i < T.n[es]; i++) {
    if (cnt[i] >= r.aw[k][0] && chain(T, es, cnt, r, k, 0, i)) return true;
  }
  return false;
}

export function canMatch(
  T: Trump,
  es: number,
  cnt: Int8Array,
  r: Req,
): boolean {
  return matchAdj(T, es, cnt, r, 0);
}

/**
 * The hardest rung of the ladder that these cards can meet. A play is drawn
 * from the hand, so if it met a harder rung the hand would too.
 */
export function bindingReq(
  T: Trump,
  es: number,
  cnt: Int8Array,
  f: Format,
): Req {
  const L = requirements(f);
  for (const r of L.r) {
    if (matchAdj(T, es, cnt, r, 0)) return r;
  }
  return L.r[L.r.length - 1];
}

function holds(hand: Uint8Array, cards: number[]): boolean {
  const have = hand.slice();
  for (const c of cards) {
    if (c >= NCARD || have[c] === 0) return false;
    have[c] -= 1;
  }
  return true;
}

export function isLegalFollow(
  T: Trump,
  hand: Uint8Array,
  f: Format,
  cards: number[],
): boolean {
  if (cards.length !== f.size || !holds(hand, cards)) return false;
  const mine = new Int8Array(MAXI);
  let inSuit = 0;
  for (const c of cards) {
    if (T.es[c] === f.suit) {
      mine[T.idx[c]] += 1;
      inSuit += 1;
    }
  }
  const cnt = new Int8Array(MAXI);
  const have = suitCounts(T, hand, f.suit, cnt);
  if (inSuit < f.size) return inSuit === have;
  if (f.size === 1 || have === f.size) return true;
  return canMatch(T, f.suit, mine, bindingReq(T, f.suit, cnt, f));
}

export function isLegalLead(
  T: Trump,
  hand: Uint8Array,
  cards: number[],
): boolean {
  if (cards.length === 0 || !holds(hand, cards)) return false;
  for (let i = 1; i < cards.length; i++) {
    if (T.es[cards[i]] !== T.es[cards[0]]) return false;
  }
  return true;
}

// ------------------------------------------------------------------------- winning

interface Matcher {
  T: Trump;
  f: Format;
  win: Format;
  out: Format;
  es: number;
  outranks: boolean;
  seq: number[];
  cnt: Int8Array;
  nodes: number;
}

function before(a: Unit, b: Unit): boolean {
  if (a.len !== b.len) return a.len > b.len;
  return a.w > b.w;
}

function assignChain(
  M: Matcher,
  k: number,
  u: number,
  j: number,
  at: number,
): boolean {
  const w = M.f.u[u].w;
  if (M.cnt[at] < w) return false;
  M.cnt[at] -= w;
  M.out.u[u].c[j] = M.T.order[M.es][at];
  let ok = false;
  if (j + 1 === M.f.u[u].len) {
    ok = assign(M, k + 1);
  } else {
    for (let s = 0; s < M.T.nsucc[M.es][at]; s++) {
      if (assignChain(M, k, u, j + 1, M.T.succ[M.es][at][s])) {
        ok = true;
        break;
      }
    }
  }
  M.cnt[at] += w;
  return ok;
}

function assign(M: Matcher, k: number): boolean {
  M.nodes += 1;
  if (M.nodes > 20000) return false;
  if (k === M.f.nu) return true;
  const u = M.seq[k];
  let hi = M.T.n[M.es] - 1;
  if (k) {
    const prev = M.seq[k - 1];
    const same =
      M.f.u[prev].w === M.f.u[u].w && M.f.u[prev].len === M.f.u[u].len;
    if (same) hi = M.T.idx[M.out.u[prev].c[0]];
  }
  for (let i = hi; i >= 0; i--) {
    if (M.cnt[i] < M.f.u[u].w) continue;
    if (!M.outranks && M.T.opos[M.es][i] <= M.T.pos[M.win.u[u].c[0]])
      return false;
    if (assignChain(M, k, u, 0, i)) return true;
  }
  return false;
}

/**
 * Whether `cards` takes the trick from `win`; fills `out` with the winning
 * units. Every unit has to beat its counterpart, in the led suit or in trump.
 */
export function beats(
  T: Trump,
  f: Format,
  win: Format,
  cards: number[],
  out: Format,
): boolean {
  const es = T.es[cards[0]];
  if (
    cards.length !== f.size ||
    (es !== f.suit && es !== TRUMP) ||
    (win.suit === TRUMP && es !== TRUMP)
  ) {
    return false;
  }
  for (let i = 1; i < cards.length; i++) {
    if (T.es[cards[i]] !== es) return false;
  }
  const outranks = es === TRUMP && win.suit !== TRUMP;
  if (f.size === 1) {
    if (!outranks && T.pos[cards[0]] <= T.pos[win.u[0].c[0]]) return false;
    out.suit = es;
    out.size = 1;
    out.nu = 1;
    out.u = [{ w: 1, len: 1, c: [cards[0]] }];
    return true;
  }
  const M: Matcher = {
    T,
    f,
    win,
    out,
    es,
    outranks,
    seq: [],
    cnt: new Int8Array(MAXI),
    nodes: 0,
  };
  for (const c of cards) M.cnt[T.idx[c]] += 1;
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
    let j = M.seq.length;
    M.seq.push(i);
    while (j > 0 && before(f.u[i], f.u[M.seq[j - 1]])) {
      M.seq[j] = M.seq[j - 1];
      j -= 1;
    }
    M.seq[j] = i;
  }
  return assign(M, 0);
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
