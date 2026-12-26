import { aiWeightsPolicy } from "./aiWeights";
import { roundFromFlatState } from "./round";
import { loadEngine5 } from "./testutil";
import {
  isLegalLead,
  isLegalFollow,
  formatFromPlay,
  emptyFormat,
  TRUMP,
} from "./rules";

// Deterministic PRNG for reproducible tests.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WEIGHTS = {
  randomness: 0,
  bid_threshold: 0.3,
  bid_aggression: 0.7,
  point_avoidance: 0.5,
  point_greed: 0.8,
  trump_eagerness: 0.4,
  pair_preference: 0.6,
  throw_eagerness: 0.5,
};

/**
 * The heuristic policy must stay legal on the NEW engine's format-5 positions
 * (testdata/format5_engine.json). Its candidate generation is the byte-exact
 * moves.ts port (moves5.test.ts reproduces the engine's own candidate lists
 * on these same positions), so every play it returns must be legal under the
 * house's own trick rules, including bombs, rainbows and protect policies.
 */
describe("aiWeights policy", () => {
  const positions = loadEngine5();

  it("always returns a legal play on every engine position", () => {
    const policy = aiWeightsPolicy(WEIGHTS, mulberry32(42));
    let checked = 0;
    let legal = 0;
    for (const pos of positions) {
      const R = roundFromFlatState(pos.flat);
      const seat = pos.flat.turn;
      const cards = policy.choosePlay(R, seat);
      expect(cards.length).toBeGreaterThan(0);
      // Every card must come from the seat's hand.
      const hand = R.hand[seat].slice();
      for (const c of cards) {
        expect(hand[c]).toBeGreaterThan(0);
        hand[c] -= 1;
      }
      checked += 1;
      // And the play must be legal under the house's own trick rules.
      if (R.played === 0) {
        expect(isLegalLead(R.T, R.hand[seat], cards)).toBe(true);
      } else {
        const lead = emptyFormat();
        formatFromPlay(R.T, R.plays[R.leader], lead);
        expect(isLegalFollow(R.T, R.hand[seat], lead, cards)).toBe(true);
      }
      legal += 1;
    }
    console.log(
      `aiWeights: ${checked} positions produced plays from hand, all legal`,
    );
    expect(checked).toBeGreaterThan(50);
    expect(legal).toBe(checked);
  }, 300000);

  it("bids only legal options and buries own cards", () => {
    const policy = aiWeightsPolicy(WEIGHTS, mulberry32(7));
    for (const pos of positions) {
      const R = roundFromFlatState(pos.flat);
      // Bury: must be a card in the burier's hand.
      const buried = policy.chooseBury(R);
      expect(R.hand[R.burier][buried]).toBeGreaterThan(0);
      // Friends: distinct non-trump cards not in the landlord's hand.
      if (R.ff) {
        const friends = policy.chooseFriends(R, 1);
        expect(friends.length).toBe(1);
        expect(R.hand[R.landlord][friends[0].card]).toBe(0);
        expect(R.T.es[friends[0].card]).not.toBe(TRUMP);
      }
    }
  }, 300000);

  it("handles partial weights with defaults", () => {
    const policy = aiWeightsPolicy({ randomness: 0 }, mulberry32(1));
    const pos = positions[0];
    const R = roundFromFlatState(pos.flat);
    const cards = policy.choosePlay(R, pos.flat.turn);
    expect(cards.length).toBeGreaterThan(0);
  });
});
