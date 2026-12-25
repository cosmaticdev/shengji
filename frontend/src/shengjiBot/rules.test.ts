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
  unitBeatable,
  suitCounts,
  emptyFormat,
  cloneFormat,
  NCARD,
  MAXI,
  TRUMP,
  Format,
} from "./rules";

interface GTCase {
  rank: number;
  suit: number | null;
  es: number[];
  strength: number[];
  unit_cases: { cards: number[]; units: [number, number[]][] | null }[];
  structured: { cards: number[]; units: [number, number[]][] | null }[];
  legal: {
    hand: number[];
    lead: number[];
    follow: number[];
    is_legal_lead: boolean;
    is_legal_follow: boolean;
  }[];
  winners: { plays: number[][]; winner: number }[];
  throws: { cards: number[]; others: number[][]; result: number[] }[];
}

const gt = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "rules_ground_truth.json"),
    "utf-8",
  ),
) as GTCase[];

function handArray(cards: number[]): Uint8Array {
  const h = new Uint8Array(NCARD);
  for (const c of cards) h[c] += 1;
  return h;
}

function unitsOf(T: Trump, cards: number[]): [number, number[]][] | null {
  const f = emptyFormat();
  if (!formatFromPlay(T, cards, f)) return null;
  return f.u.slice(0, f.nu).map((u) => [u.w, u.c.slice(0, u.len)]);
}

describe("rules port vs Cython ground truth", () => {
  it("matches effective suits and strengths for every card", () => {
    for (const c of gt) {
      const T = new Trump(c.rank, c.suit === null ? -1 : c.suit);
      for (let card = 0; card < NCARD; card++) {
        expect(T.es[card]).toBe(c.es[card]);
        expect(T.pos[card]).toBe(c.strength[card]);
      }
    }
  });

  it("matches unit decomposition of random and structured plays", () => {
    for (const c of gt) {
      const T = new Trump(c.rank, c.suit === null ? -1 : c.suit);
      for (const uc of [...c.unit_cases, ...c.structured]) {
        expect(unitsOf(T, uc.cards)).toEqual(uc.units);
      }
    }
  });

  it("matches lead and follow legality", () => {
    for (const c of gt) {
      const T = new Trump(c.rank, c.suit === null ? -1 : c.suit);
      for (const l of c.legal) {
        const hand = handArray(l.hand);
        expect(isLegalLead(T, hand, l.lead)).toBe(l.is_legal_lead);
        const f = emptyFormat();
        if (!formatFromPlay(T, l.lead, f)) continue;
        expect(isLegalFollow(T, hand, f, l.follow)).toBe(l.is_legal_follow);
      }
    }
  });

  it("matches trick winners", () => {
    for (const c of gt) {
      const T = new Trump(c.rank, c.suit === null ? -1 : c.suit);
      for (const w of c.winners) {
        const f = emptyFormat();
        if (!formatFromPlay(T, w.plays[0], f)) continue;
        let win = cloneFormat(f);
        let best = 0;
        for (let i = 1; i < w.plays.length; i++) {
          const out = emptyFormat();
          if (beats(T, f, win, w.plays[i], out)) {
            win = out;
            best = i;
          }
        }
        expect(best).toBe(w.winner);
      }
    }
  });

  it("matches throw checks", () => {
    for (const c of gt) {
      const T = new Trump(c.rank, c.suit === null ? -1 : c.suit);
      for (const t of c.throws) {
        const f = emptyFormat();
        if (!formatFromPlay(T, t.cards, f)) continue;
        let result: number[] | null = null;
        if (f.nu > 1) {
          for (const other of t.others) {
            const h = handArray(other);
            const cnt = new Int8Array(MAXI);
            suitCounts(T, h, f.suit, cnt);
            for (let i = 0; i < f.nu; i++) {
              if (unitBeatable(T, f.suit, cnt, f.u[i])) {
                const cards: number[] = [];
                for (let j = 0; j < f.u[i].len; j++) {
                  for (let k = 0; k < f.u[i].w; k++) cards.push(f.u[i].c[j]);
                }
                result = cards;
                break;
              }
            }
            if (result) break;
          }
        }
        if (!result) result = [...t.cards].sort((a, b) => a - b);
        expect(result).toEqual(t.result);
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
    // fives in spades decomposes as two units; adjacent pairs would merge
    // into one tractor; three copies of one card is a single unit.
    const T = new Trump(0, -1);
    const cnt = new Int8Array(MAXI);
    // spades: es = 0; order[0] lists spades weakest first (twos removed)
    const threeIdx = T.idx[2]; // three of spades
    const fiveIdx = T.idx[4]; // five of spades
    cnt[threeIdx] = 2;
    cnt[fiveIdx] = 2;
    const f: Format = emptyFormat();
    const nu = decompose(T, 0, cnt, f);
    expect(nu).toBe(2);
    expect(f.size).toBe(4);
    // adjacent pairs merge into a single tractor unit
    const cntT = new Int8Array(MAXI);
    cntT[threeIdx] = 2;
    cntT[T.idx[3]] = 2; // four of spades
    const fT = emptyFormat();
    expect(decompose(T, 0, cntT, fT)).toBe(1);
    expect(fT.u[0].w).toBe(2);
    expect(fT.u[0].len).toBe(2);
    // three of a kind is a single unit
    const cnt2 = new Int8Array(MAXI);
    cnt2[threeIdx] = 3;
    const f2 = emptyFormat();
    expect(decompose(T, 0, cnt2, f2)).toBe(1);
    expect(f2.u[0].w).toBe(3);
    expect(f2.u[0].len).toBe(1);
  });

  it("trump suit ordering puts level cards and jokers on top", () => {
    const T = new Trump(5, 2); // rank six, diamonds trump
    // biggest trump is the big joker
    expect(T.es[53]).toBe(TRUMP);
    expect(T.pos[53]).toBe(15);
    expect(T.pos[52]).toBe(14);
    // the trump-suit level card sits above off-suit level cards
    expect(T.pos[2 * 13 + 5]).toBe(13);
    expect(T.pos[0 * 13 + 5]).toBe(12);
    // plain suits keep their natural order minus the level card
    expect(T.es[0]).toBe(0);
    expect(T.pos[0]).toBe(0); // two of spades is the weakest spade
  });
});
