/**
 * Byte-exact validation of the rules.ts port (format 5) against the NEW
 * Cython engine's ground truth in testdata/format5_rules.json (dumped by
 * gen_rules5_gt.py from the Rules API).
 *
 * Covers effective suits/strengths, unit decomposition, lead/follow legality,
 * trick winners and throw checks across trump configurations and trick-rule
 * policies (protect, throw_win, tractor width/length, bombs, rainbow),
 * including rainbow and bomb situations.
 */

import * as fs from "fs";
import * as path from "path";

import {
  Trump,
  cardPoints,
  decompose,
  formatFromPlay,
  isLegalFollow,
  isLegalLead,
  beats,
  setWinner,
  beatable,
  emptyFormat,
  NCARD,
  MAXI,
  TRUMP,
  RAINBOW,
  Format,
} from "./rules";
import { Policy } from "./house";

interface GTCase {
  rank: number;
  suit: number | null;
  policy: [number, number, number, number, number, number];
  es: number[];
  strength: number[];
  unit_cases: { cards: number[]; units: [number, number[]][] | null }[];
  structured: { cards: number[]; units: [number, number[]][] | null }[];
  legal: {
    hand: number[];
    lead: number[];
    follow: number[];
    is_legal_lead: boolean;
    is_legal_follow: boolean | null;
  }[];
  winners: { plays: number[][]; winner: number }[];
  throws: { cards: number[]; others: number[][]; result: number[] }[];
}

const gt = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "format5_rules.json"),
    "utf-8",
  ),
) as { cases: GTCase[] };

function handArray(cards: number[]): Uint8Array {
  const h = new Uint8Array(NCARD);
  for (const c of cards) h[c] += 1;
  return h;
}

function policyOf(c: GTCase): Policy {
  const [protect, throw_win, width, length, bombs, rainbow] = c.policy;
  return { protect, throw_win, width, length, bombs, rainbow };
}

function trumpOf(c: GTCase): Trump {
  return new Trump(c.rank, c.suit === null ? -1 : c.suit, policyOf(c));
}

function unitsOf(T: Trump, cards: number[]): [number, number[]][] | null {
  const f = emptyFormat();
  if (!formatFromPlay(T, cards, f)) return null;
  return f.u.slice(0, f.nu).map((u) => [u.w, u.c.slice(0, u.len)]);
}

let comparisons = 0;

describe("rules port vs NEW engine ground truth (format 5)", () => {
  it("matches effective suits and strengths for every card", () => {
    for (const c of gt.cases) {
      const T = trumpOf(c);
      for (let card = 0; card < NCARD; card++) {
        expect(T.es[card]).toBe(c.es[card]);
        expect(T.pos[card]).toBe(c.strength[card]);
        comparisons += 2;
      }
    }
  });

  it("matches unit decomposition of random, structured, and rainbow plays", () => {
    for (const c of gt.cases) {
      const T = trumpOf(c);
      for (const uc of [...c.unit_cases, ...c.structured]) {
        expect(unitsOf(T, uc.cards)).toEqual(uc.units);
        comparisons += 1;
      }
    }
  });

  it("matches lead and follow legality", () => {
    for (const c of gt.cases) {
      const T = trumpOf(c);
      for (const l of c.legal) {
        const hand = handArray(l.hand);
        expect(isLegalLead(T, hand, l.lead)).toBe(l.is_legal_lead);
        comparisons += 1;
        if (l.is_legal_follow === null) continue; // engine raised (bad lead)
        const f = emptyFormat();
        if (!formatFromPlay(T, l.lead, f)) continue;
        expect(isLegalFollow(T, hand, f, l.follow)).toBe(l.is_legal_follow);
        comparisons += 1;
      }
    }
  });

  it("matches trick winners", () => {
    for (const c of gt.cases) {
      const T = trumpOf(c);
      for (const w of c.winners) {
        const f = emptyFormat();
        if (!formatFromPlay(T, w.plays[0], f)) continue;
        const win = emptyFormat();
        setWinner(f, w.plays[0], win);
        let best = 0;
        for (let i = 1; i < w.plays.length; i++) {
          const out = emptyFormat();
          if (beats(T, f, win, w.plays[i], out)) {
            // win = out (copy, as the engine assigns the struct)
            win.suit = out.suit;
            win.size = out.size;
            win.nu = out.nu;
            win.u = out.u.map((u) => ({ w: u.w, len: u.len, c: u.c.slice() }));
            best = i;
          }
        }
        expect(best).toBe(w.winner);
        comparisons += 1;
      }
    }
  });

  it("matches throw checks", () => {
    for (const c of gt.cases) {
      const T = trumpOf(c);
      for (const t of c.throws) {
        const f = emptyFormat();
        if (!formatFromPlay(T, t.cards, f)) continue;
        let result: number[] | null = null;
        if (f.nu > 1) {
          for (const other of t.others) {
            const h = handArray(other);
            const i = beatable(T, h, f);
            if (i >= 0 && f.suit === RAINBOW) {
              result = t.cards
                .filter((c2) => c2 % 13 === f.u[i].c[0] % 13)
                .sort((a, b) => a - b);
              break;
            }
            if (i >= 0) {
              const cards: number[] = [];
              for (let j = 0; j < f.u[i].len; j++) {
                for (let k = 0; k < f.u[i].w; k++) cards.push(f.u[i].c[j]);
              }
              result = cards;
              break;
            }
          }
        }
        if (!result) result = [...t.cards].sort((a, b) => a - b);
        expect(result).toEqual(t.result);
        comparisons += 1;
      }
    }
  });

  it("card points match the reference (5s, 10s, kings)", () => {
    expect(cardPoints(3)).toBe(5); // five of spades
    expect(cardPoints(8)).toBe(10); // ten of spades
    expect(cardPoints(11)).toBe(10); // king of spades
    expect(cardPoints(0)).toBe(0);
    expect(cardPoints(52)).toBe(0);
    expect(cardPoints(53)).toBe(0);
  });

  it("decompose prefers the longest single unit", () => {
    // No-trump, rank 0 (twos are trump). A pair of threes plus a pair of
    // fives in spades decomposes as two units; adjacent pairs merge into a
    // tractor; three copies of one card is a single unit.
    const T = new Trump(0, -1);
    const cnt = new Int8Array(MAXI);
    const threeIdx = T.idx[2]; // three of spades
    const fiveIdx = T.idx[4]; // five of spades
    cnt[threeIdx] = 2;
    cnt[fiveIdx] = 2;
    const f: Format = emptyFormat();
    expect(decompose(T, 0, cnt, f)).toBe(2);
    expect(f.size).toBe(4);
    const cntT = new Int8Array(MAXI);
    cntT[threeIdx] = 2;
    cntT[T.idx[3]] = 2; // four of spades
    const fT = emptyFormat();
    expect(decompose(T, 0, cntT, fT)).toBe(1);
    expect(fT.u[0].w).toBe(2);
    expect(fT.u[0].len).toBe(2);
    const cnt2 = new Int8Array(MAXI);
    cnt2[threeIdx] = 3;
    const f2 = emptyFormat();
    expect(decompose(T, 0, cnt2, f2)).toBe(1);
    expect(f2.u[0].w).toBe(3);
    expect(f2.u[0].len).toBe(1);
  });

  it("trump suit ordering puts level cards and jokers on top", () => {
    const T = new Trump(5, 2); // rank six, diamonds trump
    expect(T.es[53]).toBe(TRUMP);
    expect(T.pos[53]).toBe(15);
    expect(T.pos[52]).toBe(14);
    expect(T.pos[2 * 13 + 5]).toBe(13);
    expect(T.pos[0 * 13 + 5]).toBe(12);
    expect(T.es[0]).toBe(0);
    expect(T.pos[0]).toBe(0);
  });

  it("supports the no-trump rank 13", () => {
    const T = new Trump(13, -1);
    // No card has rank 13, so plain cards keep their natural order and only
    // the jokers are trump.
    expect(T.es[0]).toBe(0);
    expect(T.pos[0]).toBe(0);
    expect(T.es[52]).toBe(TRUMP);
    expect(T.pos[52]).toBe(1);
    expect(T.pos[53]).toBe(2);
    expect(() => new Trump(13, 0)).toThrow();
  });

  afterAll(() => {
    console.log(`rules5.test.ts: ${comparisons} comparisons performed`);
  });
});
