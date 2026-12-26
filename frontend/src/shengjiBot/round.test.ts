import {
  roundFromFlatState,
  attackPoints,
  emptyRoundView,
  computeDeck,
  FlatState,
  PLAY_STATE,
  PLAY_ACTION,
  SETUP_DIM,
  PLAY_STATE_3,
  PLAY_STATE_4,
  PLAY_ACTION_3,
  PLAY_ACTION_4,
  SETUP_DIM_3,
  SETUP_DIM_4,
} from "./round";
import {
  NCARD,
  MAXN,
  Trump,
  cardPoints,
  formatFromPlay,
  emptyFormat,
} from "./rules";
import {
  computeScale,
  defaultHouseRules,
  defaultPolicy,
  houseFromSettings,
  policyFromHouse,
} from "./house";
import { loadEngine5 } from "./testutil";

/**
 * roundFromFlatState rebuilds a RoundView from the flat state the NEW engine
 * dumped for each play position (testdata/format5_engine.json). Every field the
 * flat state records is compared; the cumulative trackers (seen, by, voids,
 * nopair) are covered indirectly by moves5.test.ts and features5.test.ts, which
 * read them and match the engine byte for byte.
 */
describe("roundFromFlatState against the NEW engine's flat states", () => {
  const positions = loadEngine5();

  it("reproduces every recorded field for all positions", () => {
    const failures: string[] = [];
    for (const pos of positions) {
      const flat = pos.flat;
      const R = roundFromFlatState(flat);
      const bad = (field: string, expected: unknown, actual: unknown): void => {
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          failures.push(
            `${pos.id} ${field}: expected ${JSON.stringify(expected)} ` +
              `actual ${JSON.stringify(actual)}`,
          );
        }
      };
      bad("n", flat.players, R.n);
      bad("d", flat.decks, R.d);
      bad("ff", flat.finding_friends, R.ff);
      bad("phase", flat.phase, R.phase);
      bad("rank", flat.rank, R.rank);
      bad("landlord", flat.landlord, R.landlord);
      bad("openSeat", flat.landlord < 0, R.openSeat);
      bad("turn", flat.turn, R.turn);
      bad("ksize", flat.kitty_size, R.ksize);
      bad("buried", flat.kitty.length, R.buried);
      bad("drawn", flat.drawn, R.drawn);
      bad("burier", flat.burier, R.burier);
      bad("loose", flat.loose, R.loose);
      bad("ranks", flat.ranks, R.ranks.slice(0, flat.players));
      bad("total", flat.total, R.total);
      bad("copies", flat.copies, Array.from(R.copies));
      bad(
        "ncards",
        (flat.copies ?? []).reduce((a, b) => a + b, 0),
        R.ncards,
      );
      bad("house", flat.house, R.H);
      bad("scale", computeScale(flat.house ?? R.H, flat.decks), R.S);
      bad("policy", policyFromHouse(flat.house ?? R.H), R.T.P);
      bad("trump rank", flat.rank, R.T.rank);
      bad("trump suit", flat.trump_suit ?? -1, R.T.suit);
      bad("points", flat.points, R.pts.slice(0, R.n));
      bad(
        "teams",
        flat.teams.map((t) => (t === "defend" ? 1 : t === "attack" ? 0 : -1)),
        Array.from(R.team.slice(0, R.n)),
      );
      bad(
        "hand sizes",
        flat.hands.map((h) => h.length),
        R.hn.slice(0, R.n),
      );
      for (let s = 0; s < R.n; s++) {
        const counts = new Array(NCARD).fill(0);
        for (const c of flat.hands[s]) counts[c] += 1;
        bad(`hand[${s}]`, counts, Array.from(R.hand[s]));
      }
      const kitty = new Array(NCARD).fill(0);
      for (const c of flat.kitty) kitty[c] += 1;
      bad("kitty", kitty, Array.from(R.kitty));
      bad("played", flat.trick.length, R.played);
      if (flat.trick.length > 0) {
        bad("leader", flat.trick[0][0], R.leader);
        const lead = emptyFormat();
        formatFromPlay(R.T, flat.trick[0][1], lead);
        bad("lead", lead, R.lead);
        let tpts = 0;
        for (const [, cards] of flat.trick) {
          for (const c of cards) tpts += cardPoints(c);
        }
        bad("tpts", tpts, R.tpts);
      }
      // Every card the engine saw is seen here too.
      const seen = new Array(NCARD).fill(0);
      for (const [, cards] of [...(flat.history ?? []), ...flat.trick]) {
        for (const c of cards) seen[c] += 1;
      }
      bad("seen", seen, Array.from(R.seen));
      // Points captured by the attacking team.
      let attack = 0;
      for (let s = 0; s < R.n; s++) {
        if (R.team[s] === 0) attack += flat.points[s] ?? 0;
      }
      bad("attackPoints", attack, attackPoints(R));
    }
    if (failures.length) console.log(failures.slice(0, 15).join("\n"));
    expect(failures).toEqual([]);
  }, 300000);

  it("derives the same deck computeDeck does when no copies are recorded", () => {
    for (const pos of positions) {
      const flat = pos.flat;
      if (!flat.house || !flat.ranks) continue;
      const shape = computeDeck(
        flat.house,
        flat.decks,
        flat.players,
        flat.ranks,
        flat.landlord,
      );
      if (!shape) continue;
      const R = roundFromFlatState({
        ...flat,
        copies: undefined,
        total: undefined,
      });
      expect(Array.from(R.copies)).toEqual(Array.from(shape.copies));
      expect(R.ncards).toBe(shape.ncards);
      expect(R.total).toBe(shape.total);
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
    expect(R.fines.length).toBe(MAXN);
    expect(R.fines.every((f) => f === 0)).toBe(true);
    expect(R.T.P).toEqual(defaultPolicy());
  });

  it("attackPoints nets fines like game.pyx's attack_points", () => {
    // Attackers (team 0) contribute pts - fines; defenders (team 1) contribute
    // their fines to the attackers. Seats with no team yet contribute nothing.
    const R = roundFromFlatState({
      ...flat,
      teams: ["attack", "defend", "attack", null],
      points: [30, 40, 10, 5],
      fines: [10, 20, 0, 0],
    });
    expect(R.fines.slice(0, 4)).toEqual([10, 20, 0, 0]);
    expect(attackPoints(R)).toBe(30 - 10 + 20 + (10 - 0));
    // No fines: plain point sum over the attacking team.
    const R2 = roundFromFlatState({
      ...flat,
      teams: ["attack", "defend", "attack", null],
      points: [30, 40, 10, 5],
    });
    expect(attackPoints(R2)).toBe(40);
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

  it("carries the format-5 encoder dimensions", () => {
    expect(PLAY_STATE_3).toBe(1352);
    expect(PLAY_ACTION_3).toBe(204);
    expect(SETUP_DIM_3).toBe(433);
    expect(PLAY_STATE_4).toBe(1484);
    expect(PLAY_ACTION_4).toBe(262);
    expect(SETUP_DIM_4).toBe(515);
    expect(PLAY_STATE).toBe(1730);
    expect(PLAY_ACTION).toBe(270);
    expect(SETUP_DIM).toBe(695);
  });
});
