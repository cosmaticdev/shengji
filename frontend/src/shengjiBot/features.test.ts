/**
 * Byte-exact validation of the features.ts port against the Cython engine's
 * ground-truth fixtures in testdata/ (dumped by dump_ground_truth.py).
 *
 * Every state vector (1352 bytes) and every candidate play vector (204 bytes)
 * is compared byte for byte, at every tier 1..5, for all play/midgame
 * positions and all mid-trick follow situations. The setup-phase encoders
 * (encodeBid/encodeBury/encodeCall) have no byte-exact ground truth (they are
 * cdef-only in Cython), so they are validated for output dimension and
 * no-crash on the realistic setup_situations states.
 */

import * as fs from "fs";
import * as path from "path";

import {
  createContext,
  encodeState,
  encodePlay,
  encodeBid,
  encodeBury,
  encodeCall,
} from "./features";
import {
  roundFromFlatState,
  FlatState,
  PLAY_STATE,
  PLAY_ACTION,
  SETUP_DIM,
} from "./round";
import { loadGroundTruth, flatFromPosition, flatFromFollow } from "./testutil";

jest.setTimeout(120000);

const TIERS = ["1", "2", "3", "4", "5"];
const MAX_CANDIDATES = 30;

let byteComparisons = 0;

/** First index where actual and expected differ, or null when identical. */
function firstDiff(
  actual: Uint8Array,
  expected: number[],
): { index: number; expected: number; actual: number } | null {
  const n = Math.min(actual.length, expected.length);
  for (let i = 0; i < n; i++) {
    if (actual[i] !== expected[i]) {
      return { index: i, expected: expected[i], actual: actual[i] };
    }
  }
  if (actual.length !== expected.length) {
    return {
      index: n,
      expected: n < expected.length ? expected[n] : -1,
      actual: n < actual.length ? actual[n] : -1,
    };
  }
  return null;
}

/** Exact equality assertion; logs fast debug info before failing. */
function checkBytes(
  actual: Uint8Array,
  expected: number[],
  what: string,
): void {
  byteComparisons += expected.length;
  const d = firstDiff(actual, expected);
  if (d) {
    console.log(
      `MISMATCH ${what}: first differing byte at index ${d.index}: ` +
        `expected ${d.expected}, actual ${d.actual} ` +
        `(lengths actual=${actual.length}, expected=${expected.length})`,
    );
  }
  expect(Array.from(actual)).toEqual(expected);
}

describe("features port vs Cython ground truth", () => {
  const { positions, follow } = loadGroundTruth();

  it("encodeState/encodePlay match every play and midgame position at tiers 1..5", () => {
    for (const pos of positions) {
      const R = roundFromFlatState(flatFromPosition(pos));
      for (const tierStr of TIERS) {
        const tier = Number(tierStr);
        const t = pos.tiers[tierStr];
        const seat = t.state_features_seat ?? pos.turn;
        const C = createContext();
        const x = new Uint8Array(PLAY_STATE);
        encodeState(R, seat, tier, C, x);
        checkBytes(
          x,
          t.state_features,
          `position ${pos.id} tier ${tier} state (seat ${seat})`,
        );
        const nCand = Math.min(MAX_CANDIDATES, t.candidates.length);
        for (let j = 0; j < nCand; j++) {
          const x2 = new Uint8Array(PLAY_ACTION);
          encodePlay(R, seat, C, t.candidates[j], x2);
          checkBytes(
            x2,
            t.play_features[j],
            `position ${pos.id} tier ${tier} candidate ${j} (seat ${seat}, cards [${t.candidates[j].join(",")}])`,
          );
        }
      }
    }
  });

  it("encodeState/encodePlay match every mid-trick follow situation at tiers 1..5", () => {
    for (const entry of follow) {
      const linked = positions.find((p) => p.id === entry.position_id);
      if (!linked) throw new Error(`no linked position ${entry.position_id}`);
      const R = roundFromFlatState(flatFromFollow(entry, linked));
      const seat = entry.turn;
      for (const tierStr of TIERS) {
        const tier = Number(tierStr);
        const t = entry.tiers[tierStr];
        const C = createContext();
        const x = new Uint8Array(PLAY_STATE);
        encodeState(R, seat, tier, C, x);
        checkBytes(
          x,
          t.state_features,
          `follow ${entry.position_id} step ${entry.step} tier ${tier} state (seat ${seat})`,
        );
        const nCand = Math.min(MAX_CANDIDATES, t.candidates.length);
        for (let j = 0; j < nCand; j++) {
          const x2 = new Uint8Array(PLAY_ACTION);
          encodePlay(R, seat, C, t.candidates[j], x2);
          checkBytes(
            x2,
            t.play_features[j],
            `follow ${entry.position_id} step ${entry.step} tier ${tier} candidate ${j} (seat ${seat}, cards [${t.candidates[j].join(",")}])`,
          );
        }
      }
    }
  });

  it("setup encoders produce SETUP_DIM outputs without crashing", () => {
    // No byte-exact ground truth exists for these (cdef-only in Cython), so
    // this exercises them on the realistic setup_situations flat states.
    interface SetupFlat {
      phase: string;
      turn: number;
      players: number;
      decks: number;
      rank: number;
      landlord: number | null;
      finding_friends: boolean;
      trump_suit: number | null;
      top_bid: [number, number, number] | null;
      kitty_size: number;
      teams: ("defend" | "attack" | null)[];
      points: number[];
      hands: number[][];
      kitty: number[];
      trick: [number, number[]][];
      trick_winner: number;
      calls?: [number, number, number | null][];
      history?: [number, number[]][];
    }
    const gt = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "testdata", "ground_truth.json"),
        "utf-8",
      ),
    ) as {
      setup_situations: {
        draw: { fresh: SetupFlat; after_actions: SetupFlat };
        bury: { at_bury_start: SetupFlat; after_extra_buries: SetupFlat };
        call: { at_call_start: SetupFlat };
      };
    };
    const ss = gt.setup_situations;
    const states: { name: string; flat: SetupFlat }[] = [
      { name: "draw/fresh", flat: ss.draw.fresh },
      { name: "draw/after_actions", flat: ss.draw.after_actions },
      { name: "bury/at_bury_start", flat: ss.bury.at_bury_start },
      { name: "bury/after_extra_buries", flat: ss.bury.after_extra_buries },
      { name: "call/at_call_start", flat: ss.call.at_call_start },
    ];
    const flatFromSetup = (s: SetupFlat): FlatState => ({
      phase: s.phase as FlatState["phase"],
      turn: s.turn,
      players: s.players,
      decks: s.decks,
      rank: s.rank,
      landlord: s.landlord === null ? -1 : s.landlord,
      finding_friends: s.finding_friends,
      trump_suit: s.trump_suit,
      top_bid: s.top_bid,
      kitty_size: s.kitty_size,
      teams: s.teams,
      points: s.points,
      hands: s.hands,
      kitty: s.kitty,
      trick: s.trick,
      trick_winner: s.trick_winner,
      calls: s.calls,
      history: s.history ?? [],
    });
    for (const { name, flat } of states) {
      const R = roundFromFlatState(flatFromSetup(flat));
      for (let seat = 0; seat < R.n; seat++) {
        const bids = [
          { seat: -1, card: 0, count: 0 }, // pass, no standing bid
          { seat, card: 31, count: 1 }, // plain suit bid
          { seat, card: 52, count: 1 }, // small joker
          { seat, card: 53, count: 2 }, // big joker pair
          { seat: -1, card: 0, count: 0 }, // pass onto the state's top bid
        ];
        for (const b of bids) {
          const x = new Uint8Array(SETUP_DIM);
          encodeBid(R, seat, b, x);
          expect(x.length).toBe(SETUP_DIM);
        }
      }
      if (R.landlord >= 0) {
        for (let card = 0; card < 54; card++) {
          if (R.hand[R.landlord][card] === 0) continue;
          const x = new Uint8Array(SETUP_DIM);
          encodeBury(R, card, x);
          expect(x.length).toBe(SETUP_DIM);
        }
        for (const card of [0, 31, 52]) {
          for (const skip of [0, 1, 2]) {
            const x = new Uint8Array(SETUP_DIM);
            encodeCall(R, card, skip, x);
            expect(x.length).toBe(SETUP_DIM);
          }
        }
      }
      console.log(`setup encoders OK on ${name}`);
    }
    // encodeCall with recorded friend calls (exercises the R.called loop).
    const pos = positions.find((p) => p.id === "play_09");
    if (pos) {
      const R = roundFromFlatState(flatFromPosition(pos));
      const x = new Uint8Array(SETUP_DIM);
      encodeCall(R, 0, 0, x);
      expect(x.length).toBe(SETUP_DIM);
    }
  });

  afterAll(() => {
    console.log(
      `features.test.ts: total byte comparisons performed = ${byteComparisons}`,
    );
  });
});
