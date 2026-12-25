/**
 * RoundView: the slice of game state the Shengji-Bot encoders read, mirrored
 * from shengji_bot/engine/game.pxd's Round struct. In live play the browser
 * only knows its own hand and public information; every field here is either
 * public or own-seat information, which is all the encoders ever read.
 *
 * Also contains the wire-format card mapping for rbtying/shengji servers and
 * the public-information play update (a port of apply_play's public parts).
 */

import {
  Trump,
  Format,
  NCARD,
  NES,
  TRUMP,
  SMALL_JOKER,
  cardPoints,
  formatFromPlay,
  beats,
  emptyFormat,
  cloneFormat,
  suitCounts,
  MAXI,
} from "./rules";

export const ONE = 100;
export const SLOTS = 58;
export const MEMORY = 5;
export const PLAY_STATE = 1352;
export const PLAY_ACTION = 204;
export const SETUP_DIM = 433;
export const HOLDERS = MEMORY + 1;
export const BELIEF = SLOTS * HOLDERS;

export type Phase = "draw" | "bury" | "call" | "play" | "done";

export interface Bid {
  seat: number; // -1 when nobody has bid
  card: number;
  count: number;
}

export interface RoundView {
  n: number; // players
  d: number; // decks
  ff: boolean; // finding friends
  phase: Phase;
  rank: number; // 0 (two) .. 12 (ace)
  landlord: number; // -1 until settled
  openSeat: boolean;
  turn: number;
  ncards: number;
  drawn: number;
  ksize: number;
  buried: number;
  T: Trump;
  bid: Bid;
  /** Card counts per seat; in live play only the viewing seat is filled. */
  hand: Uint8Array[];
  hn: number[];
  /** Buried cards; in live play filled only when the viewer is the landlord. */
  kitty: Uint8Array;
  seen: Uint8Array;
  by: Uint8Array[];
  known: Uint8Array[];
  voids: Int8Array[];
  nopair: Int8Array[];
  /** 1 defending, 0 attacking, -1 not revealed yet. */
  team: Int8Array;
  nf: number;
  called: number;
  fcard: number[];
  fskip: number[];
  fseat: number[];
  pts: number[];
  leader: number;
  played: number;
  winner: number;
  tpts: number;
  lead: Format;
  win: Format;
  /** Cards played in the current trick, per seat. */
  plays: number[][];
}

export function emptyRoundView(): RoundView {
  const hand: Uint8Array[] = [];
  const by: Uint8Array[] = [];
  const known: Uint8Array[] = [];
  const voids: Int8Array[] = [];
  const nopair: Int8Array[] = [];
  for (let i = 0; i < 8; i++) {
    hand.push(new Uint8Array(NCARD));
    by.push(new Uint8Array(NCARD));
    known.push(new Uint8Array(NCARD));
    voids.push(new Int8Array(NES));
    nopair.push(new Int8Array(NES));
  }
  return {
    n: 4,
    d: 2,
    ff: false,
    phase: "play",
    rank: 0,
    landlord: -1,
    openSeat: false,
    turn: 0,
    ncards: 108,
    drawn: 0,
    ksize: 0,
    buried: 0,
    T: new Trump(0, -1),
    bid: { seat: -1, card: 0, count: 0 },
    hand,
    hn: [0, 0, 0, 0, 0, 0, 0, 0],
    kitty: new Uint8Array(NCARD),
    seen: new Uint8Array(NCARD),
    by,
    known,
    voids,
    nopair,
    team: new Int8Array(8).fill(-1),
    nf: 0,
    called: 0,
    fcard: [],
    fskip: [],
    fseat: [],
    pts: [0, 0, 0, 0, 0, 0, 0, 0],
    leader: 0,
    played: 0,
    winner: 0,
    tpts: 0,
    lead: emptyFormat(),
    win: emptyFormat(),
    plays: [[], [], [], [], [], [], [], []],
  };
}

// ------------------------------------------------------------- wire card mapping

const SUIT_BASE = [0x1f0a1, 0x1f0b1, 0x1f0c1, 0x1f0d1]; // spades, hearts, diamonds, clubs
const SMALL_JOKER_CHAR = 0x1f0df;
const BIG_JOKER_CHAR = 0x1f0cf;
export const UNKNOWN_CHAR = 0x1f0a0;

/** Maps a server card character to a Shengji-Bot card id (0..53), or -1. */
export function cardCharToId(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (cp === SMALL_JOKER_CHAR) return SMALL_JOKER;
  if (cp === BIG_JOKER_CHAR) return SMALL_JOKER + 1;
  for (let s = 0; s < 4; s++) {
    const o = cp - SUIT_BASE[s];
    if (o < 0 || o > 13) continue;
    // o: 0 = ace, 1..9 = two..ten, 10 = jack, 11 = knight (unused), 12 = queen, 13 = king
    let rank: number;
    if (o === 0) rank = 12;
    else if (o >= 1 && o <= 9) rank = o - 1;
    else if (o === 10) rank = 9;
    else if (o === 12) rank = 10;
    else if (o === 13) rank = 11;
    else return -1; // knight
    return s * 13 + rank;
  }
  return -1;
}

/** Maps a Shengji-Bot card id to the server's card character. */
export function cardIdToChar(id: number): string {
  if (id === SMALL_JOKER) return String.fromCodePoint(SMALL_JOKER_CHAR);
  if (id === SMALL_JOKER + 1) return String.fromCodePoint(BIG_JOKER_CHAR);
  const s = Math.floor(id / 13);
  const r = id % 13;
  // rank 0..12 = two..ace; wire offset: ace 0, two..ten 1..9, jack 10, queen 12, king 13
  let o: number;
  if (r === 12) o = 0;
  else if (r <= 8) o = r + 1;
  else if (r === 9) o = 10;
  else if (r === 10) o = 12;
  else o = 13;
  return String.fromCodePoint(SUIT_BASE[s] + o);
}

const RANK_STRINGS = [
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  "10",
  "J",
  "Q",
  "K",
  "A",
];

export function rankStringToInt(s: string): number {
  const i = RANK_STRINGS.indexOf(s);
  if (i < 0) throw new Error(`bad rank string ${s}`);
  return i;
}

export function rankIntToString(r: number): string {
  return RANK_STRINGS[r];
}

const SUIT_CHARS: Record<string, number> = { "♤": 0, "♡": 1, "♢": 2, "♧": 3 };

/** Parses a server Trump JSON value into { rank, suit } (suit -1 = no-trump). */
export function parseTrump(trump: unknown): { rank: number; suit: number } {
  const t = trump as Record<string, { suit?: string; number?: string | null }>;
  if (t && typeof t === "object" && "Standard" in t) {
    const std = t.Standard;
    return {
      rank: rankStringToInt(std.number!),
      suit: SUIT_CHARS[std.suit!],
    };
  }
  if (t && typeof t === "object" && "NoTrump" in t) {
    const nt = t.NoTrump;
    return {
      rank: nt.number == null ? 0 : rankStringToInt(nt.number),
      suit: -1,
    };
  }
  throw new Error(`bad trump ${JSON.stringify(trump)}`);
}

/** Converts server card characters to card ids, skipping redactions. */
export function cardsFromChars(chars: string[]): number[] {
  const out: number[] = [];
  for (const ch of chars) {
    const id = cardCharToId(ch);
    if (id >= 0) out.push(id);
  }
  return out;
}

// ------------------------------------------------- public-information play update

/**
 * Updates the cumulative public trackers (seen, by, known, voids, nopair) for
 * one play. `lead` is the trick's lead format; pass isLead for the first play
 * of a trick. Hand sizes, points and turn order are NOT touched: live runners
 * take those from authoritative server states, and test constructors take
 * them from the flat state.
 */
export function applyPlayTrackers(
  R: RoundView,
  lead: Format,
  seat: number,
  cards: number[],
  isLead: boolean,
): void {
  if (!isLead) noteFollow(R, lead, seat, cards);
  for (const c of cards) {
    R.seen[c] += 1;
    R.by[seat][c] += 1;
    if (R.known[seat][c]) R.known[seat][c] -= 1;
  }
}

/** What the table learns from how a player followed (port of _note_follow). */
function noteFollow(
  R: RoundView,
  lead: Format,
  seat: number,
  cards: number[],
): void {
  const s = lead.suit;
  let inSuit = 0;
  for (const c of cards) {
    if (R.T.es[c] === s) inSuit += 1;
  }
  if (inSuit < cards.length) {
    R.voids[seat][s] = 1;
    R.nopair[seat][s] = 1;
    return;
  }
  let need = 0;
  let widest = 1;
  for (let i = 0; i < lead.nu; i++) {
    widest = Math.max(widest, lead.u[i].w);
    if (lead.u[i].w === 2) need += lead.u[i].len;
  }
  if (widest !== 2) return;
  const c = new Uint8Array(NCARD);
  let have = 0;
  for (const card of cards) {
    c[card] += 1;
    if (c[card] % 2 === 0) have += 1;
  }
  if (have < need) R.nopair[seat][s] = 1;
}

/**
 * Recomputes the current-trick fields (lead, win, winner, played, tpts,
 * plays) from an ordered list of (seat, cards) plays, leader first, and
 * applies the cumulative trackers for each play. Points and hand sizes are
 * not touched.
 */
export function computeTrick(R: RoundView, trick: [number, number[]][]): void {
  R.plays = [[], [], [], [], [], [], [], []];
  R.played = 0;
  R.tpts = 0;
  R.lead = emptyFormat();
  R.win = emptyFormat();
  if (trick.length === 0) return;
  R.leader = trick[0][0];
  R.winner = trick[0][0];
  for (let i = 0; i < trick.length; i++) {
    const [seat, cards] = trick[i];
    if (i === 0) {
      formatFromPlay(R.T, cards, R.lead);
      R.win = cloneFormat(R.lead);
      R.winner = seat;
    } else {
      const out = emptyFormat();
      if (beats(R.T, R.lead, R.win, cards, out)) {
        R.win = out;
        R.winner = seat;
      }
    }
    applyPlayTrackers(R, R.lead, seat, cards, i === 0);
    for (const c of cards) R.tpts += cardPoints(c);
    R.plays[seat] = cards.slice();
    R.played += 1;
  }
}

/**
 * Port of apply_play's public parts plus _note_follow and _end_trick, for live
 * runners that evolve a RoundView incrementally from game start. Throw
 * resolution is deliberately excluded: callers pass the cards that actually
 * counted (from a server state), so the lead format is computed directly.
 */
export function applyPlayPublic(
  R: RoundView,
  seat: number,
  cards: number[],
): void {
  if (R.played === 0) {
    R.lead = emptyFormat();
    formatFromPlay(R.T, cards, R.lead);
    R.win = cloneFormat(R.lead);
    R.winner = seat;
    applyPlayTrackers(R, R.lead, seat, cards, true);
  } else {
    const out = emptyFormat();
    if (beats(R.T, R.lead, R.win, cards, out)) {
      R.win = out;
      R.winner = seat;
    }
    applyPlayTrackers(R, R.lead, seat, cards, false);
  }
  for (const c of cards) {
    R.hand[seat][c] -= 1;
    R.tpts += cardPoints(c);
  }
  R.hn[seat] -= cards.length;
  R.plays[seat] = cards.slice();
  R.played += 1;
  if (R.played === R.n) {
    endTrick(R);
  } else {
    R.turn = (seat + 1) % R.n;
  }
}

/** Port of _end_trick's public parts (friend reveals, points, next leader). */
function endTrick(R: RoundView): void {
  if (R.ff) {
    for (let k = 0; k < R.n; k++) {
      const s = (R.leader + k) % R.n;
      for (const c of R.plays[s]) {
        for (let f = 0; f < R.nf; f++) {
          if (R.fcard[f] !== c) continue;
          if (R.fskip[f]) {
            R.fskip[f] -= 1;
          } else if (R.fseat[f] < 0) {
            R.fseat[f] = s;
            R.team[s] = 1;
          }
        }
      }
    }
    let openCalls = 0;
    for (let f = 0; f < R.nf; f++) if (R.fseat[f] < 0) openCalls += 1;
    if (openCalls === 0 || R.hn[R.leader] === 0) {
      for (let s = 0; s < R.n; s++) {
        if (R.team[s] < 0) R.team[s] = 0;
      }
    }
  }
  R.pts[R.winner] += R.tpts;
  if (R.hn[R.leader] === 0) {
    R.phase = "done";
    return;
  }
  R.leader = R.winner;
  R.turn = R.winner;
  R.played = 0;
  R.tpts = 0;
  R.plays = [[], [], [], [], [], [], [], []];
}

/** Cards that could still be in another hand, as far as this tier can tell. */
export function unseenCards(
  R: RoundView,
  seat: number,
  tier: number,
  out: Uint8Array,
): void {
  for (let c = 0; c < NCARD; c++) {
    out[c] = R.d - R.hand[seat][c];
    if (tier >= 4) out[c] -= R.seen[c];
    if (tier >= 3 && seat === R.landlord) out[c] -= R.kitty[c];
  }
  if (tier < 4) {
    for (let k = 0; k < R.played; k++) {
      const s = (R.leader + k) % R.n;
      for (const c of R.plays[s]) out[c] -= 1;
    }
  }
}

export function othersVoid(
  R: RoundView,
  seat: number,
  tier: number,
  es: number,
): boolean {
  if (tier < 3) return false;
  for (let s = 0; s < R.n; s++) {
    if (s !== seat && !R.voids[s][es]) return false;
  }
  return true;
}

/** Sum of points captured by the attacking team. */
export function attackPoints(R: RoundView): number {
  let t = 0;
  for (let i = 0; i < R.n; i++) {
    if (R.team[i] === 0) t += R.pts[i];
  }
  return t;
}

// --------------------------------------------------- flat-state test constructor

/** Normalized flat table state, as dumped in the ground-truth fixtures. */
export interface FlatState {
  phase: Phase;
  turn: number;
  players: number;
  decks: number;
  rank: number;
  landlord: number;
  finding_friends: boolean;
  trump_suit: number | null;
  top_bid?: [number, number, number] | null;
  kitty_size: number;
  teams: ("defend" | "attack" | null)[];
  points: number[];
  hands: number[][];
  kitty: number[];
  trick: [number, number[]][];
  trick_winner: number;
  calls?: [number, number, number | null][];
  history?: [number, number[]][];
  drawn?: number;
  bid_no?: number;
}

/**
 * Builds a RoundView from a flat state. Hands, points, teams and friends are
 * taken from the flat state as-is (they are current values); the cumulative
 * trackers (seen, by, voids, nopair) are replayed from the recorded history,
 * chunked into tricks of n plays, plus the current trick. Used by tests
 * against the Cython engine's ground truth, where full hands are known.
 */
export function roundFromFlatState(flat: FlatState): RoundView {
  const R = emptyRoundView();
  R.n = flat.players;
  R.d = flat.decks;
  R.ff = flat.finding_friends;
  R.phase = flat.phase;
  R.rank = flat.rank;
  R.landlord = flat.landlord;
  R.openSeat = flat.landlord < 0;
  R.turn = flat.turn;
  R.ncards = NCARD * flat.decks;
  R.ksize = flat.kitty_size;
  R.buried = flat.kitty.length;
  R.drawn = flat.drawn ?? R.ncards - R.ksize;
  R.T = new Trump(flat.rank, flat.trump_suit === null ? -1 : flat.trump_suit);
  if (flat.top_bid) {
    R.bid = {
      seat: flat.top_bid[0],
      card: flat.top_bid[1],
      count: flat.top_bid[2],
    };
  }
  for (let s = 0; s < R.n; s++) {
    for (const c of flat.hands[s]) R.hand[s][c] += 1;
    R.hn[s] = flat.hands[s].length;
    const t = flat.teams[s];
    R.team[s] = t === "defend" ? 1 : t === "attack" ? 0 : -1;
    R.pts[s] = flat.points[s] ?? 0;
  }
  for (const c of flat.kitty) R.kitty[c] += 1;
  if (flat.calls) {
    R.nf = flat.calls.length;
    R.called = flat.calls.length;
    for (const [card, nth, seat] of flat.calls) {
      R.fcard.push(card);
      R.fskip.push(nth);
      R.fseat.push(seat === null ? -1 : seat);
    }
  } else if (R.ff) {
    R.nf = Math.floor(R.n / 2) - 1;
  }
  // Replay completed tricks from history for the cumulative trackers only.
  const history = flat.history ?? [];
  for (let i = 0; i + R.n <= history.length; i += R.n) {
    const chunk = history.slice(i, i + R.n);
    const lead = emptyFormat();
    formatFromPlay(R.T, chunk[0][1], lead);
    for (let k = 0; k < chunk.length; k++) {
      applyPlayTrackers(R, lead, chunk[k][0], chunk[k][1], k === 0);
    }
  }
  // Current trick: recompute formats and apply trackers.
  computeTrick(R, flat.trick);
  if (flat.trick.length === 0) {
    // A fresh trick is led by the winner of the previous one.
    R.leader = flat.trick_winner;
    R.winner = flat.trick_winner;
  }
  R.turn = flat.turn;
  return R;
}

/** Re-exports for convenience of ported modules. */
export { suitCounts, MAXI, TRUMP };
