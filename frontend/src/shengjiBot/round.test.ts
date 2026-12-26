import * as fs from "fs";
import * as path from "path";

import {
  roundFromFlatState,
  attackPoints,
  emptyRoundView,
  FlatState,
} from "./round";
import { NCARD, MAXN, Trump } from "./rules";
import {
  computeScale,
  defaultHouseRules,
  defaultPolicy,
  houseFromSettings,
} from "./house";

// Temporary construction check: compares RoundView summaries against the
// Python engine's table state for every ground-truth position.
const gt = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "ground_truth.json"),
    "utf-8",
  ),
) as { play_positions: FlatState[]; midgame_positions: FlatState[] };

const pySummary = JSON.parse(
  fs.readFileSync("C:/Users/cael/Desktop/gt_summary_python.json", "utf-8"),
) as Record<
  string,
  {
    turn: number;
    trick: [number, number[]][];
    trick_winner: number;
    points: number[];
    phase: string;
    hand_sizes: number[];
    attack_points: number;
    teams: (string | null)[];
  }
>;

describe("roundFromFlatState construction", () => {
  it("matches the Python table state for every position", () => {
    const positions = [
      ...gt.play_positions.map((p) => ({
        ...p,
        id: (p as { id?: string }).id,
      })),
      ...gt.midgame_positions.map((p) => ({
        ...p,
        id: (p as { id?: string }).id,
      })),
    ];
    for (const pos of positions) {
      const id = (pos as unknown as { id: string }).id;
      const R = roundFromFlatState(pos as unknown as FlatState);
      const py = pySummary[id];
      expect(R.turn).toBe(py.turn);
      expect(R.winner).toBe(py.trick_winner);
      expect(R.phase).toBe(py.phase);
      expect(R.pts.slice(0, R.n)).toEqual(py.points);
      expect(R.hn.slice(0, R.n)).toEqual(py.hand_sizes);
      expect(attackPoints(R)).toBe(py.attack_points);
      const teams = Array.from(R.team.slice(0, R.n)).map((t) =>
        t === 1 ? "defend" : t === 0 ? "attack" : null,
      );
      expect(teams).toEqual(py.teams);
      // leader of the fresh trick is the trick winner
      expect(R.leader).toBe(py.trick_winner);
      expect(R.played).toBe(0);
    }
  });
});

// Format-5 foundation: the new RoundView fields and raised capacities.
describe("format-5 foundation fields", () => {
  const flat: FlatState = {
    phase: "play",
    turn: 0,
    players: 4,
    decks: 2,
    rank: 0,
    landlord: 0,
    finding_friends: false,
    trump_suit: 0,
    kitty_size: 8,
    teams: [null, null, null, null],
    points: [0, 0, 0, 0],
    hands: [[], [], [], []],
    kitty: [],
    trick: [],
    trick_winner: 0,
  };

  it("emptyRoundView defaults reproduce current behavior", () => {
    const R = emptyRoundView();
    expect(R.H).toEqual(houseFromSettings({}));
    expect(R.S).toEqual({ step: 40, need: 80, free: 120, even: 0 });
    expect(R.copies.length).toBe(NCARD);
    expect(Array.from(R.copies)).toEqual(new Array(NCARD).fill(2));
    expect(R.burier).toBe(R.landlord);
    expect(R.burier).toBe(-1);
    expect(R.ranks.length).toBe(MAXN);
    expect(R.ranks.every((r) => r === R.rank)).toBe(true);
    expect(R.total).toBe(200); // 100 points per deck, 2 decks
    expect(R.loose).toBe(true);
    expect(R.hand.length).toBe(MAXN);
    expect(R.by.length).toBe(MAXN);
    expect(R.known.length).toBe(MAXN);
    expect(R.voids.length).toBe(MAXN);
    expect(R.nopair.length).toBe(MAXN);
    expect(R.plays.length).toBe(MAXN);
    expect(R.team.length).toBe(MAXN);
    expect(R.hn.length).toBe(MAXN);
    expect(R.pts.length).toBe(MAXN);
    expect(R.T.P).toEqual(defaultPolicy());
  });

  it("roundFromFlatState fills safe defaults for the new fields", () => {
    const R = roundFromFlatState(flat);
    expect(R.H).toEqual(houseFromSettings({}, 2));
    expect(R.S).toEqual(computeScale(R.H, 2));
    expect(R.S).toEqual({ step: 40, need: 80, free: 120, even: 0 });
    expect(Array.from(R.copies)).toEqual(new Array(NCARD).fill(2));
    expect(R.burier).toBe(0); // the landlord
    expect(R.ranks.every((r) => r === 0)).toBe(true);
    expect(R.total).toBe(200);
    expect(R.ncards).toBe(108);
    expect(R.loose).toBe(true);
    expect(R.T.P).toEqual(defaultPolicy());
  });

  it("roundFromFlatState honors explicit house, copies, burier and ranks", () => {
    const house = {
      ...defaultHouseRules(),
      protect: "all" as const,
      tractor_width: 3,
      step: 25,
      even_steps: true,
    };
    const copies = new Array(NCARD).fill(2);
    copies[3] = 1; // one fewer 5 of spades (5 points)
    const R = roundFromFlatState({
      ...flat,
      house,
      copies,
      burier: 2,
      ranks: [1, 2, 3, 4],
      loose: false,
    });
    expect(R.H.protect).toBe("all");
    expect(R.S).toEqual({ step: 50, need: 100, free: 150, even: 1 });
    expect(R.copies[3]).toBe(1);
    expect(R.ncards).toBe(107);
    expect(R.total).toBe(195);
    expect(R.burier).toBe(2);
    expect(R.ranks.slice(0, 4)).toEqual([1, 2, 3, 4]);
    expect(R.loose).toBe(false);
    // The trump carries the house's trick policy.
    expect(R.T.P.protect).toBe(4);
    expect(R.T.P.width).toBe(1);
  });

  it("roundFromFlatState derives the house from server settings", () => {
    const R = roundFromFlatState({
      ...flat,
      settings: {
        trick_draw_policy: "NoFormatBasedDraw",
        game_scoring_parameters: { step_size_per_deck: 25 },
      },
    });
    expect(R.H.protect).toBe("all");
    expect(R.H.step).toBe(25);
    expect(R.H.uncapped).toBe(true);
    expect(R.S.step).toBe(50);
  });

  it("Trump takes an optional policy, copied", () => {
    expect(new Trump(0, -1).P).toEqual(defaultPolicy());
    const P = {
      protect: 4,
      throw_win: 2,
      width: 1,
      length: -1,
      bombs: 2,
      rainbow: 5,
    };
    const T = new Trump(9, 2, P);
    expect(T.P).toEqual(P);
    expect(T.P).not.toBe(P);
  });
});
