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
  RAINBOW,
  SMALL_JOKER,
  BIG_JOKER,
  cardPoints,
  formatFromPlay,
  beats,
  setWinner,
  isBomb,
  emptyFormat,
  suitCounts,
  MAXI,
  MAXN,
} from "./rules";
import {
  HouseRules,
  HouseSettings,
  Scale,
  computeScale,
  houseFromSettings,
  policyFromHouse,
} from "./house";

export const ONE = 100;
export const SLOTS = 58;
export const MEMORY = 5;
export const NEAR = 8; // seats from here on are only summarised (features.pxd)
export const TABLE = 56; // features about the table and its rules
export const FAR = 16; // about players further than seven seats away
// Blocks were added at the end of each of these three as more rules were
// supported (features.pxd); format 5 is current.
export const PLAY_STATE_3 = 1352;
export const PLAY_ACTION_3 = 204;
export const SETUP_DIM_3 = 433;
export const PLAY_STATE_4 = PLAY_STATE_3 + 16 + 2 * SLOTS; // 1484
export const PLAY_ACTION_4 = PLAY_ACTION_3 + SLOTS; // 262
export const SETUP_DIM_4 = SETUP_DIM_3 + 24 + SLOTS; // 515
export const PLAY_STATE = PLAY_STATE_4 + TABLE + FAR + 3 * SLOTS; // 1730
export const PLAY_ACTION = PLAY_ACTION_4 + 8; // 270
export const SETUP_DIM = SETUP_DIM_4 + TABLE + 8 + 2 * SLOTS; // 695
export const HOLDERS = MEMORY + 1;
export const BELIEF = SLOTS * HOLDERS;

export type Phase = "draw" | "bury" | "call" | "play" | "done" | "steal";

export interface Bid {
  seat: number; // -1 when nobody has bid
  card: number;
  count: number;
}

export interface RoundView {
  /** House rules in absolute values (house.py's HouseRules model). */
  H: HouseRules;
  /** How points turn into levels, derived from H and d. */
  S: Scale;
  n: number; // players
  d: number; // decks
  ff: boolean; // finding friends
  phase: Phase;
  rank: number; // 0 (two) .. 12 (ace)
  /** Per-seat rank while there is no landlord (open-seat bidding). */
  ranks: number[];
  landlord: number; // -1 until settled
  openSeat: boolean;
  /** Who buried the kitty last: the landlord unless it was stolen. */
  burier: number;
  turn: number;
  ncards: number;
  drawn: number;
  ksize: number;
  buried: number;
  /** Total card points in the decks. */
  total: number;
  /** Per-card copy count in the decks; may be fewer than d for some cards. */
  copies: Uint8Array;
  /** Allow repeating a bid endlessly, as the online game does. */
  loose: boolean;
  T: Trump;
  bid: Bid;
  /** The card each seat bid last, or -1 (game.pyx's R.bade). */
  bade: Int8Array;
  /** How many of that card each seat bid last (game.pyx's R.bade_n). */
  badeN: Int8Array;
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
  /** Throw-penalty fines assessed against each seat (game.pyx's R.fines). */
  fines: number[];
  /** Kitty cards everyone saw because nobody bid (game.pyx's R.turned). */
  turned: Uint8Array;
  /** Cards thrown away by a failed throw in the current trick (R.thrown). */
  thrown: number;
  /** Completed tricks (game.pyx's R.tricks). */
  tricks: number;
  /** 1 + winner when the last trick was won by a single rank jack, else 0 (R.jack). */
  jack: number;
  /** The round was finished early (game.pyx's R.early). */
  early: boolean;
  /** End-of-round scoring, computed at the round's end as game.pyx's _finish
   * computes it (R.att, R.delta, R.defended, R.fallen, R.bonus). */
  att: number;
  delta: number;
  defended: boolean;
  fallen: boolean;
  bonus: number;
  leader: number;
  played: number;
  winner: number;
  tpts: number;
  lead: Format;
  win: Format;
  /** Cards played in the current trick, per seat. */
  plays: number[][];
}

/** A fresh per-seat list of played-card lists, MAXN long. */
function emptyPlays(): number[][] {
  return Array.from({ length: MAXN }, () => []);
}

/** Total card points in decks with these per-card copy counts. */
function deckPoints(copies: Uint8Array): number {
  let total = 0;
  for (let c = 0; c < NCARD; c++) total += copies[c] * cardPoints(c);
  return total;
}

/** The cards a house deals, their point total and the kitty size. */
export interface DeckShape {
  copies: Uint8Array;
  ncards: number;
  total: number;
  ksize: number;
}

/**
 * Port of game.pyx's _make_deck: which cards the decks hold, how many points
 * they are worth and how big the kitty is, for a house at a table of `players`
 * with `decks` decks. `ranks` holds each seat's rank and `landlord` is -1 while
 * the bid is still open (the engine's open_seat).
 *
 * Returns null when the house does not fit the table, where the engine returns
 * one of its BAD_* codes: the step will not do, a rank that is played is missing
 * from the decks, the kitty takes too many cards out, or it leaves none to deal.
 * (read_house's own checks, such as rules that change more decks than are in
 * play, are not repeated here.)
 */
export function computeDeck(
  H: HouseRules,
  decks: number,
  players: number,
  ranks: number[],
  landlord: number,
): DeckShape | null {
  const openSeat = landlord < 0;
  // house.py normalizes lowest: zeros dropped, sorted ascending, one per deck.
  const lowest = H.lowest.filter((r) => r > 0).sort((a, b) => a - b);
  const copies = new Uint8Array(NCARD).fill(decks);
  let least = 12;
  let full = 0;
  for (let i = 0; i < decks; i++) {
    const low = i < 16 ? (lowest[i] ?? 0) : 0;
    if (low < least) {
      least = low;
      full = 0;
    }
    if (low === least) full += 1;
    for (let r = 0; r < low; r++) {
      for (let s = 0; s < 4; s++) copies[s * 13 + r] -= 1;
    }
  }
  copies[SMALL_JOKER] -= Math.min(decks, H.no_small);
  copies[BIG_JOKER] -= Math.min(decks, H.no_big);
  let n = 0;
  let total = 0;
  for (let c = 0; c < NCARD; c++) {
    n += copies[c];
    total += copies[c] * cardPoints(c);
  }
  const S = computeScale(H, decks);
  if (S.step <= (S.even ? 0 : 5) || S.step > total || S.step % 5 !== 0) {
    return null;
  }
  for (let i = 0; i < players; i++) {
    // copies[0..12] are suit 0's cards, so copies[r] counts rank r in a suit.
    if (
      (openSeat || i === landlord) &&
      ranks[i] < 13 &&
      copies[ranks[i]] === 0
    ) {
      return null;
    }
  }
  let size: number;
  if (H.kitty === null) {
    size = n % players;
    if (size === 0) size = players;
    if (size < 5) size += players;
  } else {
    size = H.kitty;
    // Take out low cards until the rest deals evenly, but not a rank that
    // somebody needs.
    let r = least;
    if (openSeat) {
      const bad = new Array(13).fill(false);
      bad[3] = true; // fives, tens and kings are points
      bad[8] = true;
      bad[11] = true;
      for (let i = 0; i < players; i++) {
        if (ranks[i] < 13) bad[ranks[i]] = true;
      }
      while (r < 13 && bad[r]) r += 1;
      if (r === 13) r = least;
    } else if (ranks[landlord] === least && least < 12) {
      r += 1;
    }
    const remove = size < n ? (n - size) % players : 0;
    if (remove > 4 * full) return null;
    for (let i = 0; i < remove; i++) {
      const c = (3 - (i % 4)) * 13 + r;
      if (copies[c] === 0) return null;
      copies[c] -= 1;
    }
    n -= remove;
  }
  if (size > n - players) return null;
  return { copies, ncards: n, total, ksize: size };
}

export function emptyRoundView(): RoundView {
  const hand: Uint8Array[] = [];
  const by: Uint8Array[] = [];
  const known: Uint8Array[] = [];
  const voids: Int8Array[] = [];
  const nopair: Int8Array[] = [];
  for (let i = 0; i < MAXN; i++) {
    hand.push(new Uint8Array(NCARD));
    by.push(new Uint8Array(NCARD));
    known.push(new Uint8Array(NCARD));
    voids.push(new Int8Array(NES));
    nopair.push(new Int8Array(NES));
  }
  const d = 2;
  const H = houseFromSettings({});
  const copies = new Uint8Array(NCARD).fill(d);
  return {
    H,
    S: computeScale(H, d),
    n: 4,
    d,
    ff: false,
    phase: "play",
    rank: 0,
    ranks: new Array(MAXN).fill(0),
    landlord: -1,
    openSeat: false,
    burier: -1,
    turn: 0,
    ncards: 108,
    drawn: 0,
    ksize: 0,
    buried: 0,
    total: deckPoints(copies),
    copies,
    loose: true,
    T: new Trump(0, -1, policyFromHouse(H)),
    bid: { seat: -1, card: 0, count: 0 },
    bade: new Int8Array(MAXN).fill(-1),
    badeN: new Int8Array(MAXN),
    hand,
    hn: new Array(MAXN).fill(0),
    kitty: new Uint8Array(NCARD),
    seen: new Uint8Array(NCARD),
    by,
    known,
    voids,
    nopair,
    team: new Int8Array(MAXN).fill(-1),
    nf: 0,
    called: 0,
    fcard: [],
    fskip: [],
    fseat: [],
    pts: new Array(MAXN).fill(0),
    fines: new Array(MAXN).fill(0),
    turned: new Uint8Array(NCARD),
    thrown: 0,
    tricks: 0,
    jack: 0,
    early: false,
    att: 0,
    delta: 0,
    defended: false,
    fallen: false,
    bonus: 0,
    leader: 0,
    played: 0,
    winner: 0,
    tpts: 0,
    lead: emptyFormat(),
    win: emptyFormat(),
    plays: emptyPlays(),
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
  if (s === RAINBOW) return; // a rainbow lead teaches nothing about suits
  let inSuit = 0;
  for (const c of cards) {
    if (R.T.es[c] === s) inSuit += 1;
  }
  if (inSuit < cards.length) {
    // A bomb may be played although the player could have followed.
    if (
      !(isBomb(R.T, cards) && (R.T.P.bombs === 1 || R.T.es[cards[0]] === TRUMP))
    ) {
      R.voids[seat][s] = 1;
      R.nopair[seat][s] = 1;
    }
    return;
  }
  // With longer tuples or tractors protected they may be keeping a longer
  // tuple, so a follow shows nothing about pairs (protect none/tractors only).
  if (R.T.P.protect !== 0 && R.T.P.protect !== 2) return;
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
  R.plays = emptyPlays();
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
      setWinner(R.lead, cards, R.win);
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
    setWinner(R.lead, cards, R.win);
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
  R.plays = emptyPlays();
}

/** Cards that could still be in another hand, as far as this tier can tell. */
export function unseenCards(
  R: RoundView,
  seat: number,
  tier: number,
  out: Uint8Array,
): void {
  for (let c = 0; c < NCARD; c++) {
    // Format 5 decks may have cards removed, so this is copies, not decks.
    out[c] = R.copies[c] - R.hand[seat][c];
    if (tier >= 4) out[c] -= R.seen[c];
    // Kitty theft makes the burier (not necessarily the landlord) the one who
    // knows the buried cards.
    if (tier >= 3 && seat === R.burier) out[c] -= R.kitty[c];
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

/** Sum of points captured by the attacking team, net of fines (game.pyx's
 * attack_points: attackers contribute pts - fines, defenders contribute
 * their fines to the attackers). */
export function attackPoints(R: RoundView): number {
  let t = 0;
  for (let i = 0; i < R.n; i++) {
    if (R.team[i] === 0) t += R.pts[i] - R.fines[i];
    else if (R.team[i] === 1) t += R.fines[i];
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
  /** Whether the landlord was decided by bidding (game.pyx's open_seat). It
   * stays true after the bid settles; defaults to `landlord < 0`. */
  open_seat?: boolean;
  trump_suit: number | null;
  top_bid?: [number, number, number] | null;
  /** All bids so far as (seat, card, count) in order; drives bade/badeN. */
  bids?: [number, number, number][];
  kitty_size: number;
  teams: ("defend" | "attack" | null)[];
  points: number[];
  /** Per-seat throw-penalty fines; defaults to zero. */
  fines?: number[];
  /** Kitty cards everyone saw because nobody bid; defaults to none. */
  turned?: number[];
  /** Cards thrown away by a failed throw in the current trick. */
  thrown?: number;
  /** Completed tricks. */
  tricks?: number;
  /** 1 + winner when the last trick was won by a single rank jack, else 0. */
  jack?: number;
  /** The round was finished early. */
  early?: boolean;
  /** End-of-round scoring as _finish computes it; defaults to zero/false. */
  att?: number;
  delta?: number;
  defended?: boolean;
  fallen?: boolean;
  bonus?: number;
  /** Per-seat known-card counts as [card, count] pairs (game.pyx's R.known);
   * defaults to none. Recorded so failed-throw fixtures can round-trip. */
  known?: [number, number][][];
  hands: number[][];
  kitty: number[];
  trick: [number, number[]][];
  trick_winner: number;
  calls?: [number, number, number | null][];
  history?: [number, number[]][];
  drawn?: number;
  bid_no?: number;
  /** House rules in absolute values; takes precedence over `settings`. */
  house?: HouseRules;
  /** Server propagated settings to derive the house rules from. */
  settings?: HouseSettings;
  /** Per-card copy counts in the decks; defaults to `decks` for every card. */
  copies?: number[];
  /** Who buried the kitty last; defaults to the landlord. */
  burier?: number;
  /** Per-seat ranks; defaults to `rank` for every seat. */
  ranks?: number[];
  /** Total card points in the decks; defaults to the copies' point sum. */
  total?: number;
  /** Allow repeating a bid endlessly; defaults to true. */
  loose?: boolean;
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
  // open_seat stays true after an open bid settles, so it is recorded
  // explicitly rather than derived from the landlord alone.
  R.openSeat = flat.open_seat ?? flat.landlord < 0;
  R.turn = flat.turn;
  R.ncards = NCARD * flat.decks;
  R.ksize = flat.kitty_size;
  R.buried = flat.kitty.length;
  // Format-5 foundation fields: house rules, scale, deck composition.
  R.H = flat.house ?? houseFromSettings(flat.settings ?? {}, flat.decks);
  R.S = computeScale(R.H, R.d);
  if (flat.ranks) {
    for (let s = 0; s < MAXN; s++) R.ranks[s] = flat.ranks[s] ?? R.rank;
  } else {
    R.ranks.fill(R.rank);
  }
  R.burier = flat.burier ?? R.landlord;
  R.loose = flat.loose ?? true;
  if (flat.copies) {
    let ncards = 0;
    for (let c = 0; c < NCARD; c++) {
      R.copies[c] = flat.copies[c] ?? R.d;
      ncards += R.copies[c];
    }
    R.ncards = ncards;
    R.total = flat.total ?? deckPoints(R.copies);
  } else {
    // No recorded deck: derive it from the house, as _make_deck does.
    const shape = computeDeck(R.H, R.d, R.n, R.ranks, R.landlord);
    if (shape) {
      R.copies = shape.copies;
      R.ncards = shape.ncards;
      R.total = shape.total;
    } else {
      R.copies.fill(R.d);
      R.total = deckPoints(R.copies);
    }
  }
  R.drawn = flat.drawn ?? R.ncards - R.ksize;
  R.T = new Trump(
    flat.rank,
    flat.trump_suit === null ? -1 : flat.trump_suit,
    policyFromHouse(R.H),
  );
  if (flat.top_bid) {
    R.bid = {
      seat: flat.top_bid[0],
      card: flat.top_bid[1],
      count: flat.top_bid[2],
    };
  }
  // Bid memory (game.pyx's bade/bade_n): each seat's last bid. Passes (count
  // 0) record nothing, as in apply_bid. When only the top bid is recorded,
  // just that seat's entry is known.
  const bidHistory = flat.bids ?? (flat.top_bid ? [flat.top_bid] : []);
  for (let i = 0; i < bidHistory.length; i++) {
    const s = bidHistory[i][0];
    const card = bidHistory[i][1];
    const count = bidHistory[i][2];
    if (count > 0 && s >= 0 && s < MAXN) {
      R.bade[s] = card;
      R.badeN[s] = count;
    }
  }
  for (let s = 0; s < R.n; s++) {
    for (const c of flat.hands[s]) R.hand[s][c] += 1;
    R.hn[s] = flat.hands[s].length;
    const t = flat.teams[s];
    R.team[s] = t === "defend" ? 1 : t === "attack" ? 0 : -1;
    R.pts[s] = flat.points[s] ?? 0;
    R.fines[s] = flat.fines?.[s] ?? 0;
  }
  for (const c of flat.kitty) R.kitty[c] += 1;
  for (const c of flat.turned ?? []) R.turned[c] += 1;
  R.thrown = flat.thrown ?? 0;
  R.tricks = flat.tricks ?? 0;
  R.jack = flat.jack ?? 0;
  R.early = flat.early ?? false;
  R.att = flat.att ?? 0;
  R.delta = flat.delta ?? 0;
  R.defended = flat.defended ?? false;
  R.fallen = flat.fallen ?? false;
  R.bonus = flat.bonus ?? 0;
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
  // Known-card counts are absolute current values (a failed throw marks cards
  // known in a way history cannot replay), so they are applied after it.
  for (let s = 0; s < R.n; s++) {
    for (const [c, k] of flat.known?.[s] ?? []) R.known[s][c] = k;
  }
  if (flat.trick.length === 0) {
    // A fresh trick is led by the winner of the previous one.
    R.leader = flat.trick_winner;
    R.winner = flat.trick_winner;
  }
  R.turn = flat.turn;
  return R;
}

/**
 * Deep copy of a RoundView for look-ahead search: sampled worlds and play-outs
 * mutate everything per-seat and per-card, while the house rules (H), scale
 * (S) and trump tables (T) are computed once and never mutated mid-round, so
 * they are shared.
 */
export function cloneRoundView(R: RoundView): RoundView {
  const copyFormat = (f: Format): Format => ({
    suit: f.suit,
    size: f.size,
    nu: f.nu,
    u: f.u.map((u) => ({ w: u.w, len: u.len, c: u.c.slice() })),
  });
  return {
    H: R.H,
    S: R.S,
    T: R.T,
    n: R.n,
    d: R.d,
    ff: R.ff,
    phase: R.phase,
    rank: R.rank,
    ranks: R.ranks.slice(),
    landlord: R.landlord,
    openSeat: R.openSeat,
    burier: R.burier,
    turn: R.turn,
    ncards: R.ncards,
    drawn: R.drawn,
    ksize: R.ksize,
    buried: R.buried,
    total: R.total,
    copies: R.copies.slice(),
    loose: R.loose,
    bid: { seat: R.bid.seat, card: R.bid.card, count: R.bid.count },
    bade: R.bade.slice(),
    badeN: R.badeN.slice(),
    hand: R.hand.map((h) => h.slice()),
    hn: R.hn.slice(),
    kitty: R.kitty.slice(),
    seen: R.seen.slice(),
    by: R.by.map((b) => b.slice()),
    known: R.known.map((k) => k.slice()),
    voids: R.voids.map((v) => v.slice()),
    nopair: R.nopair.map((v) => v.slice()),
    team: R.team.slice(),
    nf: R.nf,
    called: R.called,
    fcard: R.fcard.slice(),
    fskip: R.fskip.slice(),
    fseat: R.fseat.slice(),
    pts: R.pts.slice(),
    fines: R.fines.slice(),
    turned: R.turned.slice(),
    thrown: R.thrown,
    tricks: R.tricks,
    jack: R.jack,
    early: R.early,
    att: R.att,
    delta: R.delta,
    defended: R.defended,
    fallen: R.fallen,
    bonus: R.bonus,
    leader: R.leader,
    played: R.played,
    winner: R.winner,
    tpts: R.tpts,
    lead: copyFormat(R.lead),
    win: copyFormat(R.win),
    plays: R.plays.map((p) => p.slice()),
  };
}

/** Re-exports for convenience of ported modules. */
export { suitCounts, MAXI, TRUMP };
