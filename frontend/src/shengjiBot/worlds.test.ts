/**
 * Verifies the worlds port (worlds.ts: buryOdds, guessHolders, dealWorld,
 * dealWorldInto — agent.pyx's _bury_odds, _guess_holders, _deal_world and
 * Player.sample_deal) against ground truth dumped from the reference engine
 * (testdata/gen_worlds5_gt.py -> format5_worlds.json), plus unit tests of the
 * deal's invariants.
 *
 * Each fixture position carries the flat state from before dealing, the
 * belief slot mapping and the tier-5 state bytes at R.turn (which the test
 * rebuilds byte-exact, validating the flat-state round trip including known[]
 * and turned[]), and per model x seed the engine's sample_deal result. The
 * deal replay uses the engine's own dumped belief odds (level6) or null
 * (level5): the reference build's net inference is not bit-identical to
 * net.ts's, so guessHolders is additionally compared against the dumped odds
 * within a small tolerance that absorbs the accumulation-order difference.
 */

import * as fs from "fs";
import * as path from "path";

import { NCARD, NES, TRUMP, cardPoints } from "./rules";
import {
  FlatState,
  RoundView,
  cloneRoundView,
  roundFromFlatState,
  unseenCards,
  PLAY_STATE,
} from "./round";
import { ShengjiBotModel, modelFromNpz, padModelToCurrent } from "./net";
import { parseNpz } from "./npz";
import { createContext, encodeState } from "./features";
import { Rng } from "./agent";
import { buryOdds, guessHolders, dealWorld, dealWorldInto } from "./worlds";

interface WorldsSample {
  model: string;
  seed: number;
  /** The engine's belief odds, (n + 1) * NCARD row-major, or null (level5). */
  odds: number[] | null;
  hands: number[][];
  kitty: number[];
}

interface WorldsPosition {
  id: string;
  flat: FlatState;
  /** V.slot at R.turn (features.pyx's _make_view). */
  slot: number[];
  /** The tier-5 state bytes at R.turn. */
  state5: number[];
  samples: WorldsSample[];
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "format5_worlds.json"),
    "utf-8",
  ),
) as { positions: WorldsPosition[] };

const models = new Map<string, ShengjiBotModel>();

async function loadModel(name: string): Promise<ShengjiBotModel> {
  const file = path.join(
    __dirname,
    "..",
    "..",
    "static",
    "models",
    `${name}.npz`,
  );
  const parsed = await parseNpz(new Uint8Array(fs.readFileSync(file)));
  return padModelToCurrent(modelFromNpz(parsed));
}

beforeAll(async () => {
  for (const name of ["level5", "level6"]) {
    models.set(name, await loadModel(name));
  }
}, 300000);

const byId = new Map(fixture.positions.map((p) => [p.id, p]));

/** Expands a per-card count array into the engine's ascending card list. */
function expand(counts: Uint8Array): number[] {
  const out: number[] = [];
  for (let c = 0; c < NCARD; c++) {
    for (let i = 0; i < counts[c]; i++) out.push(c);
  }
  return out;
}

/** Total cards in a per-card count array. */
function total(counts: Uint8Array): number {
  let n = 0;
  for (let c = 0; c < NCARD; c++) n += counts[c];
  return n;
}

describe("worlds port vs NEW engine ground truth (format 5)", () => {
  it("rebuilds every position's tier-5 state bytes and belief slots byte-exact", () => {
    for (const pos of fixture.positions) {
      const R = roundFromFlatState(pos.flat);
      const C = createContext();
      const state = new Uint8Array(PLAY_STATE);
      encodeState(R, R.turn, 5, C, state);
      expect(Array.from(state)).toEqual(pos.state5);
      expect(Array.from(C.V.slot)).toEqual(pos.slot);
    }
  });

  it("replays every sample_deal byte-exact (hands per seat + kitty)", () => {
    let checked = 0;
    for (const pos of fixture.positions) {
      const R = roundFromFlatState(pos.flat);
      const me = R.turn;
      for (const sample of pos.samples) {
        const odds =
          sample.odds === null ? null : Float64Array.from(sample.odds);
        if (odds !== null) expect(odds.length).toBe((R.n + 1) * NCARD);
        // Player.sample_deal: one Rng seeded with the Player seed, up to 9
        // attempts with strict = t < 8, each attempt dealing into a fresh copy
        // of R (the engine's W[0] = R[0]); the last attempt's W is kept even
        // when all fail, as the engine's reused W would be.
        const rng = new Rng(sample.seed);
        let W = cloneRoundView(R);
        for (let t = 0; t < 9; t++) {
          W = cloneRoundView(R);
          if (dealWorldInto(W, R, me, rng, t < 8, odds)) break;
        }
        const hands: number[][] = [];
        for (let s = 0; s < R.n; s++) hands.push(expand(W.hand[s]));
        expect(hands).toEqual(sample.hands);
        expect(expand(W.kitty)).toEqual(sample.kitty);
        checked += 1;
      }
    }
    expect(checked).toBe(
      fixture.positions.reduce((n, p) => n + p.samples.length, 0),
    );
  });

  it("guessHolders reproduces the engine's dumped belief odds within net tolerance", () => {
    // The reference build accumulates with FMA vectors over half-precision
    // weights while net.ts accumulates sequentially, so the logits — and
    // therefore the odds — differ in the last ulps. The tolerance absorbs
    // that; the deal replay above uses the dumped odds and is byte-exact.
    const TOL_ABS = 1e-9;
    const TOL_REL = 1e-4;
    let worstAbs = 0;
    let worstRel = 0;
    let compared = 0;
    const model = models.get("level6")!;
    for (const pos of fixture.positions) {
      const sample = pos.samples.find(
        (s) => s.model === "level6" && s.odds !== null,
      );
      if (!sample) continue;
      const R = roundFromFlatState(pos.flat);
      const odds = guessHolders(R, model);
      const expected = sample.odds as number[];
      expect(odds.length).toBe(expected.length);
      for (let i = 0; i < odds.length; i++) {
        const diff = Math.abs(odds[i] - expected[i]);
        worstAbs = Math.max(worstAbs, diff);
        worstRel = Math.max(worstRel, diff / Math.abs(expected[i]));
        expect(diff).toBeLessThanOrEqual(
          TOL_ABS + TOL_REL * Math.abs(expected[i]),
        );
      }
      compared += 1;
    }
    expect(compared).toBe(fixture.positions.length);
    console.log(
      `worst belief-odds diff vs engine: abs ${worstAbs}, rel ${worstRel}`,
    );
  });
});

describe("guessHolders unit tests", () => {
  it("throws when the model has no belief net", () => {
    const R = roundFromFlatState(fixture.positions[0].flat);
    const model = models.get("level5")!;
    expect(model.belief).toBeNull();
    expect(() => guessHolders(R, model)).toThrow();
  });

  it("produces positive, normalized odds with the level6 model", () => {
    const model = models.get("level6")!;
    for (const pos of fixture.positions) {
      const R = roundFromFlatState(pos.flat);
      const n = R.n;
      const me = R.turn;
      const odds = guessHolders(R, model);
      expect(odds.length).toBe((n + 1) * NCARD);
      for (let i = 0; i < odds.length; i++) {
        expect(odds[i]).toBeGreaterThan(0);
        expect(Number.isFinite(odds[i])).toBe(true);
      }
      // Normalized relative to the average holder: the hand-size-weighted
      // sum over the other seats, plus the kitty when me did not bury it,
      // is 1 for every card (up to the engine's float32 store rounding).
      for (let c = 0; c < NCARD; c++) {
        let sum = 0;
        for (let s = 0; s < n; s++) {
          if (s === me) continue;
          sum += R.hn[s] * odds[s * NCARD + c];
        }
        if (me !== R.burier) sum += R.ksize * odds[n * NCARD + c];
        expect(Math.abs(sum - 1)).toBeLessThan(1e-4);
      }
    }
  });
});

describe("dealWorld unit tests", () => {
  it("buryOdds weights trumps, points and plain cards as the engine does", () => {
    const R = roundFromFlatState(byId.get("default-suit-s0")!.flat);
    let trump = -1;
    let points = -1;
    let plain = -1;
    for (let c = 0; c < NCARD; c++) {
      if (R.T.es[c] === TRUMP) {
        if (trump < 0) trump = c;
      } else if (cardPoints(c) > 0) {
        if (points < 0) points = c;
      } else if (plain < 0) {
        plain = c;
      }
    }
    expect(trump).toBeGreaterThanOrEqual(0);
    expect(points).toBeGreaterThanOrEqual(0);
    expect(plain).toBeGreaterThanOrEqual(0);
    expect(buryOdds(R, trump)).toBe(0.02);
    expect(buryOdds(R, points)).toBe(0.3);
    expect(buryOdds(R, plain)).toBe(1.0);
  });

  it("respects hand sizes, own hand, kitty size and places known cards", () => {
    const pos = byId.get("default-s1")!; // mid-trick: turn != burier
    const flat = JSON.parse(JSON.stringify(pos.flat)) as FlatState;
    const R0 = roundFromFlatState(flat);
    const me = R0.turn;
    expect(me).not.toBe(R0.burier);
    const seat = (me + 1) % R0.n;
    const held: number[] = [];
    for (let c = 0; c < NCARD && held.length < 2; c++) {
      if (R0.hand[seat][c] > 0) held.push(c);
    }
    expect(held.length).toBe(2);
    flat.known = [[], [], [], []];
    flat.known[seat] = held.map((c) => [c, 1] as [number, number]);
    const R = roundFromFlatState(flat);
    for (const seed of [1, 2, 3, 5, 8, 13, 21, 34]) {
      const W = dealWorld(R, me, new Rng(seed), false, null);
      expect(W).not.toBeNull();
      const w = W as RoundView;
      for (let s = 0; s < R.n; s++) expect(total(w.hand[s])).toBe(R.hn[s]);
      for (const c of held) {
        expect(w.hand[seat][c]).toBeGreaterThanOrEqual(1);
      }
      for (let c = 0; c < NCARD; c++) {
        expect(w.hand[me][c]).toBe(R.hand[me][c]);
      }
      expect(total(w.kitty)).toBe(R.ksize); // me != burier: kitty redealt
      // Every copy is accounted for: hands + kitty + played == the decks.
      for (let c = 0; c < NCARD; c++) {
        let sum = w.kitty[c] + R.seen[c];
        for (let s = 0; s < R.n; s++) sum += w.hand[s][c];
        expect(sum).toBe(R.copies[c]);
      }
    }
  });

  it("strict deals never put a card of a void suit in that seat's hand", () => {
    const pos = byId.get("default-s2")!;
    const R = roundFromFlatState(pos.flat);
    const me = R.turn;
    const voidSeat = (me + 2) % R.n;
    // The effective suit with the most unseen cards, so the deal has room.
    const left = new Uint8Array(NCARD);
    unseenCards(R, me, 4, left);
    const perSuit = new Array(NES).fill(0);
    for (let c = 0; c < NCARD; c++) perSuit[R.T.es[c]] += left[c];
    let es = 0;
    for (let e = 1; e < NES; e++) if (perSuit[e] > perSuit[es]) es = e;
    expect(perSuit[es]).toBeGreaterThan(0);
    R.voids[voidSeat][es] = 1;
    let successes = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const W = dealWorld(R, me, new Rng(seed), true, null);
      if (W === null) continue; // strict deals can fail; that is fine
      successes += 1;
      for (let c = 0; c < NCARD; c++) {
        if (R.T.es[c] === es) expect(W.hand[voidSeat][c]).toBe(0);
      }
      for (let s = 0; s < R.n; s++) expect(total(W.hand[s])).toBe(R.hn[s]);
    }
    expect(successes).toBeGreaterThan(0);
  });

  it("returns null for an impossible strict deal, where non-strict succeeds", () => {
    const pos = byId.get("default-s0")!; // first trick: turn == burier
    const R = roundFromFlatState(pos.flat);
    const me = R.turn;
    expect(me).toBe(R.burier);
    // Every other seat is void in every suit, so no card can be placed
    // strictly: the first card of the k = 0 pass has total weight 0.
    for (let s = 0; s < R.n; s++) {
      if (s === me) continue;
      for (let e = 0; e < NES; e++) R.voids[s][e] = 1;
    }
    for (const seed of [1, 7, 99]) {
      expect(dealWorld(R, me, new Rng(seed), true, null)).toBeNull();
      const W = dealWorld(R, me, new Rng(seed), false, null);
      expect(W).not.toBeNull();
      for (let s = 0; s < R.n; s++) {
        expect(total((W as RoundView).hand[s])).toBe(R.hn[s]);
      }
    }
  });

  it("leaves the original untouched when the dealt world is mutated", () => {
    const R = roundFromFlatState(byId.get("default-s1")!.flat);
    const me = R.turn;
    const before = {
      hand: R.hand[0][0],
      kitty: R.kitty[0],
      hn: R.hn[0],
      known: R.known[1][1],
      voids: R.voids[1][0],
      seen: R.seen[0],
    };
    const W = dealWorld(R, me, new Rng(7), false, null);
    expect(W).not.toBeNull();
    const w = W as RoundView;
    w.hand[0][0] += 1;
    w.kitty[0] += 1;
    w.hn[0] += 1;
    w.known[1][1] += 1;
    w.voids[1][0] = 1;
    w.seen[0] += 1;
    expect(R.hand[0][0]).toBe(before.hand);
    expect(R.kitty[0]).toBe(before.kitty);
    expect(R.hn[0]).toBe(before.hn);
    expect(R.known[1][1]).toBe(before.known);
    expect(R.voids[1][0]).toBe(before.voids);
    expect(R.seen[0]).toBe(before.seen);
    // cloneRoundView shares the immutable house, scale and trump tables.
    const C = cloneRoundView(R);
    expect(C.H).toBe(R.H);
    expect(C.S).toBe(R.S);
    expect(C.T).toBe(R.T);
    C.hand[0][0] += 1;
    expect(R.hand[0][0]).toBe(before.hand);
  });
});
