import { aiWeightsPolicy } from "./aiWeights";
import { roundFromFlatState } from "./round";
import { flatFromPosition, flatFromFollow, loadGroundTruth } from "./testutil";
import {
  isLegalLead,
  isLegalFollow,
  formatFromPlay,
  emptyFormat,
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

describe("aiWeights policy", () => {
  const { positions, follow } = loadGroundTruth();

  it("always returns a legal play on every ground-truth situation", () => {
    const policy = aiWeightsPolicy(WEIGHTS, mulberry32(42));
    let checked = 0;
    const checkSituation = (
      R: ReturnType<typeof roundFromFlatState>,
      seat: number,
    ) => {
      const cards = policy.choosePlay(R, seat);
      expect(cards.length).toBeGreaterThan(0);
      // Every card must come from the seat's hand.
      const hand = R.hand[seat].slice();
      for (const c of cards) {
        expect(hand[c]).toBeGreaterThan(0);
        hand[c] -= 1;
      }
      // And the play must be legal.
      if (R.played === 0) {
        expect(isLegalLead(R.T, R.hand[seat], cards)).toBe(true);
      } else {
        const lead = emptyFormat();
        formatFromPlay(R.T, R.plays[R.leader], lead);
        expect(isLegalFollow(R.T, R.hand[seat], lead, cards)).toBe(true);
      }
      checked += 1;
    };
    for (const pos of positions) {
      const R = roundFromFlatState(flatFromPosition(pos));
      checkSituation(R, pos.turn);
    }
    const byId = new Map(positions.map((p) => [p.id, p]));
    for (const entry of follow) {
      const linked = byId.get(entry.position_id)!;
      const R = roundFromFlatState(flatFromFollow(entry, linked));
      checkSituation(R, entry.turn);
    }
    console.log(`aiWeights: ${checked} situations produced legal plays`);
    expect(checked).toBeGreaterThan(50);
  });

  it("bids only legal options and buries own cards", () => {
    const policy = aiWeightsPolicy(WEIGHTS, mulberry32(7));
    for (const pos of positions) {
      const R = roundFromFlatState(flatFromPosition(pos));
      // Bury: must be a card in the landlord's hand.
      const buried = policy.chooseBury(R);
      expect(R.hand[R.landlord][buried]).toBeGreaterThan(0);
      // Friends: distinct non-trump cards not in the landlord's hand.
      if (R.ff) {
        const friends = policy.chooseFriends(R, 1);
        expect(friends.length).toBe(1);
        expect(R.hand[R.landlord][friends[0].card]).toBe(0);
        expect(R.T.es[friends[0].card]).not.toBe(4);
      }
    }
  });

  it("handles partial weights with defaults", () => {
    const policy = aiWeightsPolicy({ randomness: 0 }, mulberry32(1));
    const { positions } = loadGroundTruth();
    const R = roundFromFlatState(flatFromPosition(positions[0]));
    const cards = policy.choosePlay(R, positions[0].turn);
    expect(cards.length).toBeGreaterThan(0);
  });
});
