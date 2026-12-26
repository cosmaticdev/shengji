/**
 * Proves the features.ts port (format 5) byte-exact against the NEW Cython
 * engine's ground-truth vectors in testdata/format5_engine.json (dumped by
 * gen_engine5_gt.py).
 *
 * For every position and tier 1..5 the 1730-byte state vector and the 270-byte
 * play vector of the first 16 candidates are compared byte for byte. The play
 * vectors reuse the Context that encodeState filled, exactly as the engine's
 * agent does.
 *
 * The setup encoders (encodeBid/encodeBury/encodeCall) are cdef-only in the
 * engine, so no ground truth exists for them. They are checked for dimension
 * and byte range, and for the blocks they share with encodeState, which *is*
 * covered by ground truth: the hand thermometer [0,174), the house block, the
 * fourth-copies block and the table block. encodeState is re-run at the seat
 * the setup encoder uses, so those blocks must agree exactly.
 */

import {
  PLAY_ACTION,
  PLAY_STATE,
  PLAY_STATE_3,
  PLAY_STATE_4,
  SETUP_DIM,
  SETUP_DIM_3,
  SETUP_DIM_4,
  SLOTS,
  TABLE,
} from "./round";
import {
  Context,
  createContext,
  encodeBury,
  encodeCall,
  encodeBid,
  encodePlay,
  encodeState,
} from "./features";
import { roundFromFlatState } from "./round";
import { SMALL_JOKER } from "./rules";
import { firstDiff, loadEngine5 } from "./testutil";

const TIERS = ["1", "2", "3", "4", "5"];
const TEST_TIMEOUT = 300000;

// Offsets the two layouts share (features.pyx: _house, _fourth, _table).
const STATE_HOUSE = PLAY_STATE_3; // 1352
const STATE_FOURTH = PLAY_STATE_3 + 16; // 1368
const STATE_TABLE = PLAY_STATE_4; // 1484
const SETUP_HOUSE = SETUP_DIM_3; // 433
const SETUP_FOURTH = SETUP_DIM_3 + 24; // 457
const SETUP_TABLE = SETUP_DIM_4; // 515
const HEAD = 3 * SLOTS; // 174, the hand thermometer

let stateCompared = 0;
let playCompared = 0;
let setupChecked = 0;

describe("features port vs NEW engine ground truth (format 5)", () => {
  const positions = loadEngine5();

  it(
    "matches state and play feature vectors byte for byte",
    () => {
      const failures: string[] = [];
      for (const pos of positions) {
        const R = roundFromFlatState(pos.flat);
        const seat = pos.flat.turn;
        for (const tier of TIERS) {
          const t = Number(tier);
          const gt = pos.tiers[tier];
          if (gt.state_features_seat !== seat) {
            failures.push(
              `${pos.id} tier=${tier}: seat ${gt.state_features_seat} != ${seat}`,
            );
          }
          const C: Context = createContext();
          const x = new Uint8Array(PLAY_STATE);
          encodeState(R, seat, t, C, x);
          stateCompared += 1;
          const d = firstDiff(x, gt.state_features);
          if (d && failures.length < 12) {
            failures.push(
              `${pos.id} tier=${tier} state: first diff at ${d.index} ` +
                `expected ${d.expected} actual ${d.actual}`,
            );
          }
          const cands = gt.candidates.slice(0, gt.play_features.length);
          for (let j = 0; j < cands.length; j++) {
            const y = new Uint8Array(PLAY_ACTION);
            encodePlay(R, seat, C, cands[j], y);
            playCompared += 1;
            const dp = firstDiff(y, gt.play_features[j]);
            if (dp && failures.length < 12) {
              failures.push(
                `${pos.id} tier=${tier} play[${j}] ${JSON.stringify(cands[j])}: ` +
                  `first diff at ${dp.index} expected ${dp.expected} actual ${dp.actual}`,
              );
            }
          }
        }
      }
      if (failures.length) console.log(failures.join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "setup encoders agree with encodeState on every block they share",
    () => {
      const failures: string[] = [];
      const check = (
        id: string,
        name: string,
        v: Uint8Array,
        ref: Uint8Array,
        sameTrump: boolean,
      ): void => {
        setupChecked += 1;
        if (v.length !== SETUP_DIM) {
          failures.push(`${id} ${name}: length ${v.length} != ${SETUP_DIM}`);
          return;
        }
        for (let i = 0; i < v.length; i++) {
          if (!Number.isFinite(v[i]) || v[i] < 0 || v[i] > 255) {
            failures.push(`${id} ${name}: byte ${i} = ${v[i]}`);
            return;
          }
        }
        const blocks: [string, number, number, number, number][] = [
          ["house", SETUP_HOUSE, STATE_HOUSE, 10, 10],
          ["table", SETUP_TABLE, STATE_TABLE, TABLE, TABLE],
        ];
        if (sameTrump) {
          blocks.push(["head", 0, 0, HEAD, HEAD]);
          blocks.push(["fourth", SETUP_FOURTH, STATE_FOURTH, SLOTS, SLOTS]);
        }
        for (const [label, a, b, na, nb] of blocks) {
          const n = Math.min(na, nb);
          for (let i = 0; i < n; i++) {
            if (v[a + i] !== ref[b + i]) {
              failures.push(
                `${id} ${name}: ${label} byte ${i} = ${v[a + i]} != state ${ref[b + i]}`,
              );
              break;
            }
          }
        }
      };

      for (const pos of positions) {
        const R = roundFromFlatState(pos.flat);
        const seat = pos.flat.turn;
        const card = pos.flat.hands[seat][0] ?? 0;

        // encodeBury and encodeCall encode under R.T at R.burier / R.landlord.
        for (const [name, s, v] of [
          ["bury", R.burier, new Uint8Array(SETUP_DIM)],
          ["call", R.landlord, new Uint8Array(SETUP_DIM)],
        ] as [string, number, Uint8Array][]) {
          if (s < 0 || s >= R.n) continue;
          const ref = new Uint8Array(PLAY_STATE);
          encodeState(R, s, 5, createContext(), ref);
          if (name === "bury") encodeBury(R, card, v);
          else encodeCall(R, card, 0, v);
          check(pos.id, name, v, ref, true);
        }

        // encodeBid with a pass keeps the standing bid; its trump matches R.T
        // only when that bid names the same rank and suit, so derive it here.
        const top = R.bid;
        const bidRank = R.openSeat
          ? R.ranks[top.seat >= 0 ? top.seat : seat]
          : R.rank;
        const bidSuit =
          top.seat < 0 || top.card >= SMALL_JOKER
            ? -1
            : Math.floor(top.card / 13);
        const sameTrump = bidRank === R.T.rank && bidSuit === R.T.suit;
        const bid = new Uint8Array(SETUP_DIM);
        encodeBid(R, seat, { seat: -1, card: 0, count: 0 }, bid);
        const refBid = new Uint8Array(PLAY_STATE);
        encodeState(R, seat, 5, createContext(), refBid);
        check(pos.id, "bid-pass", bid, refBid, sameTrump);

        // A bid that changes the trump still shares the house and table blocks.
        const bid2 = new Uint8Array(SETUP_DIM);
        encodeBid(R, seat, { seat, card, count: 1 }, bid2);
        const refBid2 = new Uint8Array(PLAY_STATE);
        encodeState(R, seat, 5, createContext(), refBid2);
        check(pos.id, "bid", bid2, refBid2, false);
      }
      if (failures.length) console.log(failures.slice(0, 12).join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  afterAll(() => {
    console.log(
      `features5.test.ts: ${stateCompared} state vectors (${PLAY_STATE} bytes), ` +
        `${playCompared} play vectors (${PLAY_ACTION} bytes) and ${setupChecked} ` +
        `setup vectors (${SETUP_DIM} bytes) checked across ${positions.length} positions`,
    );
  });
});
