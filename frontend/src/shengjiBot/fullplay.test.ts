/**
 * Tests for fullplay.ts against the NEW engine's full-play ground truth
 * (testdata/format5_fullplay.json, gen_fullplay5_gt.py): every recorded step
 * replays applyFullPlay from the flat state before and deep-compares the whole
 * RoundView against the flat state after, plus unit tests for levelDelta,
 * failThrow, finishRound and outcome.
 */

import * as fs from "fs";
import * as path from "path";

import {
  applyFullPlay,
  endTrickFull,
  failThrow,
  finishRound,
  levelDelta,
  outcome,
} from "./fullplay";
import {
  FlatState,
  RoundView,
  emptyRoundView,
  roundFromFlatState,
} from "./round";
import {
  Format,
  NCARD,
  NES,
  RAINBOW,
  Trump,
  cardPoints,
  emptyFormat,
  formatFromPlay,
} from "./rules";
import {
  HouseRules,
  computeScale,
  defaultHouseRules,
  policyFromHouse,
} from "./house";

interface FullplayStep {
  id: string;
  before: FlatState;
  cards: number[];
  counted: number[];
  after: FlatState;
}

/** Loads the full-play steps (gen_fullplay5_gt.py). */
function loadFullplay(): FullplayStep[] {
  const dir = path.join(__dirname, "testdata");
  const doc = JSON.parse(
    fs.readFileSync(path.join(dir, "format5_fullplay.json"), "utf-8"),
  ) as { steps: FullplayStep[] };
  return doc.steps;
}

// ------------------------------------------------------------- compare helper

/** Field-by-field format comparison (key order must not matter). */
function formatEqual(a: Format, b: Format): boolean {
  if (a.suit !== b.suit || a.size !== b.size || a.nu !== b.nu) return false;
  // The TS invariant is u.length === nu (the engine's fixed array may hold
  // stale units beyond nu; this port never does).
  if (a.u.length !== a.nu || b.u.length !== b.nu) return false;
  for (let i = 0; i < a.nu; i++) {
    const x = a.u[i];
    const y = b.u[i];
    if (x.w !== y.w || x.len !== y.len || x.c.length !== y.c.length) {
      return false;
    }
    for (let j = 0; j < x.c.length; j++) if (x.c[j] !== y.c[j]) return false;
  }
  return true;
}

/**
 * Deep-compares two RoundViews over every field applyFullPlay can touch.
 * Plays compare as sorted multisets: the engine stores the offered card order
 * in R.plays, but the fixture dumper logs Table.play's sorted return, so the
 * reconstructed side holds sorted cards (every other field is order-free).
 */
function compareRoundViews(
  actual: RoundView,
  expected: RoundView,
  id: string,
  failures: string[],
): void {
  const bad = (field: string, ok: boolean, detail?: string): void => {
    if (!ok && failures.length < 60) {
      failures.push(`${id} ${field}${detail ? `: ${detail}` : ""}`);
    }
  };
  const arr = (a: ArrayLike<number>, b: ArrayLike<number>): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  const n = expected.n;
  bad("n", actual.n === expected.n);
  bad(
    "phase",
    actual.phase === expected.phase,
    `${actual.phase} vs ${expected.phase}`,
  );
  bad(
    "turn",
    actual.turn === expected.turn,
    `${actual.turn} vs ${expected.turn}`,
  );
  bad("leader", actual.leader === expected.leader);
  bad("played", actual.played === expected.played);
  bad("winner", actual.winner === expected.winner);
  bad("tpts", actual.tpts === expected.tpts);
  bad("thrown", actual.thrown === expected.thrown);
  bad("tricks", actual.tricks === expected.tricks);
  bad("jack", actual.jack === expected.jack);
  bad("early", actual.early === expected.early);
  bad("att", actual.att === expected.att, `${actual.att} vs ${expected.att}`);
  bad(
    "delta",
    actual.delta === expected.delta,
    `${actual.delta} vs ${expected.delta}`,
  );
  bad("defended", actual.defended === expected.defended);
  bad("fallen", actual.fallen === expected.fallen);
  bad(
    "bonus",
    actual.bonus === expected.bonus,
    `${actual.bonus} vs ${expected.bonus}`,
  );
  bad("hn", arr(actual.hn.slice(0, n), expected.hn.slice(0, n)));
  bad("pts", arr(actual.pts.slice(0, n), expected.pts.slice(0, n)));
  bad("fines", arr(actual.fines.slice(0, n), expected.fines.slice(0, n)));
  bad("team", arr(actual.team.slice(0, n), expected.team.slice(0, n)));
  bad("kitty", arr(actual.kitty, expected.kitty));
  bad("seen", arr(actual.seen, expected.seen));
  bad("turned", arr(actual.turned, expected.turned));
  bad("nf", actual.nf === expected.nf);
  bad("called", actual.called === expected.called);
  bad("fcard", arr(actual.fcard, expected.fcard));
  bad("fskip", arr(actual.fskip, expected.fskip));
  bad("fseat", arr(actual.fseat, expected.fseat));
  for (let s = 0; s < n; s++) {
    bad(`hand[${s}]`, arr(actual.hand[s], expected.hand[s]));
    bad(`by[${s}]`, arr(actual.by[s], expected.by[s]));
    bad(`known[${s}]`, arr(actual.known[s], expected.known[s]));
    bad(`voids[${s}]`, arr(actual.voids[s], expected.voids[s]));
    bad(`nopair[${s}]`, arr(actual.nopair[s], expected.nopair[s]));
    const pa = actual.plays[s].slice().sort((a, b) => a - b);
    const pb = expected.plays[s].slice().sort((a, b) => a - b);
    bad(`plays[${s}]`, arr(pa, pb), `${pa} vs ${pb}`);
  }
  bad(
    "lead",
    formatEqual(actual.lead, expected.lead),
    `${JSON.stringify(actual.lead)} vs ${JSON.stringify(expected.lead)}`,
  );
  bad(
    "win",
    formatEqual(actual.win, expected.win),
    `${JSON.stringify(actual.win)} vs ${JSON.stringify(expected.win)}`,
  );
}

// ------------------------------------------------------------------ fixtures

describe("applyFullPlay against the NEW engine's full-play ground truth", () => {
  const steps = loadFullplay();

  it("replays every step and matches the whole RoundView after", () => {
    const failures: string[] = [];
    let failedThrows = 0;
    let roundEnds = 0;
    for (const step of steps) {
      if (step.counted.length < step.cards.length) failedThrows += 1;
      if (step.after.phase === "done") roundEnds += 1;
      const R = roundFromFlatState(step.before);
      const seat = R.turn;
      applyFullPlay(R, step.cards);
      // While the trick is still on the table, the seat's play is exactly
      // the cards that counted (once the trick ends the table is cleared).
      if (step.after.trick.length > 0) {
        const counted = R.plays[seat].slice().sort((a, b) => a - b);
        const want = step.counted.slice().sort((a, b) => a - b);
        if (counted.join(",") !== want.join(",") && failures.length < 60) {
          failures.push(`${step.id} counted: ${counted} vs engine ${want}`);
        }
      }
      compareRoundViews(R, roundFromFlatState(step.after), step.id, failures);
    }
    // The fixture must actually exercise the paths under test.
    expect(failedThrows).toBeGreaterThan(50);
    expect(roundEnds).toBeGreaterThanOrEqual(16);
    expect(failures).toEqual([]);
  });

  it("covers the targeted scenarios", () => {
    const ids = new Set(steps.map((s) => s.id.replace(/-s\d+$/, "")));
    for (const tag of [
      "throw-default",
      "throw-penalty",
      "throw-rainbow",
      "ff-reveal",
      "ff-single-join",
      "jacks-fallen",
      "jacks-fallen-power",
      "power-off",
      "power-on",
      "default",
      "bombs",
      "rainbow",
      "jacks",
      "single-join",
      "friends",
      "bonus-ff",
      "uncapped",
      "even-steps",
    ]) {
      expect(ids.has(tag)).toBe(true);
    }
    // The targeted throw scenarios really failed their throws.
    for (const tag of ["throw-default", "throw-penalty", "throw-rainbow"]) {
      const step = steps.find((s) => s.id === `${tag}-s0`)!;
      expect(step.counted.length).toBeLessThan(step.cards.length);
      expect(step.after.thrown).toBe(step.cards.length - step.counted.length);
    }
    // throw_penalty assesses the fine; the default house does not.
    const pen = steps.find((s) => s.id === "throw-penalty-s0")!;
    expect(pen.after.fines?.[0]).toBe(10);
    const def = steps.find((s) => s.id === "throw-default-s0")!;
    expect(def.after.fines?.[0]).toBe(0);
    // The failed throw marks the thrown-away cards known to the leader.
    expect(def.after.known?.[0]).toEqual([[3, 2]]);
    // single_join passes the landlord's own call to the follower.
    const ffOff = steps.find((s) => s.id === "ff-reveal-s3")!;
    const ffOn = steps.find((s) => s.id === "ff-single-join-s3")!;
    expect(ffOff.after.calls).toEqual([[0, 0, 0]]);
    expect(ffOn.after.calls).toEqual([[0, 0, 1]]);
    // The rank-jack scenario falls back to two; the power pair contrasts
    // the kitty bonus multiplier (k * 2*big vs k * 2^big, big = 3).
    const fallen = steps.find((s) => s.id === "jacks-fallen-s3")!;
    expect(fallen.after.fallen).toBe(true);
    expect(fallen.after.jack).toBe(2);
    const off = steps.find((s) => s.id === "power-off-s7")!;
    const on = steps.find((s) => s.id === "power-on-s7")!;
    expect(off.after.bonus).toBe(420);
    expect(on.after.bonus).toBe(560);
  });
});

// ------------------------------------------------------------------ levelDelta

describe("levelDelta", () => {
  // Ground truth: the engine's levels_for (game.pyx's level_delta) at these
  // scales. default2: step 40, need 80, free 120; custom2: step 55, need 165,
  // free 275; default6: step 120, need 240, free 360.
  const scale2 = computeScale(defaultHouseRules(), 2);
  const scaleEven = computeScale(
    { ...defaultHouseRules(), even_steps: true },
    2,
  );
  const scaleCustom = computeScale(
    {
      ...defaultHouseRules(),
      step: 25,
      step_extra: 5,
      turnover: 3,
      deadzone: 2,
    },
    2,
  );
  const scale6 = computeScale(defaultHouseRules(), 6);

  const cases: [string, typeof scale2, boolean, [number, number][]][] = [
    [
      "default2 capped",
      scale2,
      false,
      [
        [0, 3],
        [4, 3],
        [5, 2],
        [39, 2],
        [40, 1],
        [79, 1],
        [80, 0],
        [119, 0],
        [120, -1],
        [121, -1],
        [130, -1],
        [159, -1],
        [160, -2],
        [200, -3],
        [400, -3],
        [-5, 3],
        [-10, 3],
        [-40, 3],
        [-41, 3],
        [-80, 3],
      ],
    ],
    [
      "default2 uncapped",
      scale2,
      true,
      [
        [0, 3],
        [5, 2],
        [40, 1],
        [80, 0],
        [120, -1],
        [121, -1],
        [160, -2],
        [200, -3],
        [400, -8],
        [-5, 3],
        [-40, 4],
        [-41, 4],
        [-80, 5],
        [-200, 8],
      ],
    ],
    [
      "even_steps",
      scaleEven,
      false,
      [
        [0, 2],
        [5, 2],
        [40, 1],
        [80, 0],
        [120, -1],
        [160, -2],
        [-5, 3],
        [-40, 3],
        [-41, 3],
        [-80, 3],
      ],
    ],
    [
      "custom scale",
      scaleCustom,
      false,
      [
        [0, 3],
        [5, 3],
        [54, 3],
        [55, 2],
        [164, 1],
        [165, 0],
        [274, 0],
        [275, -1],
        [276, -1],
        [330, -2],
        [-5, 3],
        [-55, 3],
      ],
    ],
    [
      "default6 uncapped",
      scale6,
      true,
      [
        [0, 3],
        [120, 1],
        [240, 0],
        [360, -1],
        [361, -1],
        [480, -2],
        [1000, -6],
        [-120, 4],
      ],
    ],
  ];

  for (const [label, S, uncapped, points] of cases) {
    it(`matches the engine: ${label}`, () => {
      for (const [p, want] of points) {
        expect(levelDelta(S, uncapped, p)).toBe(want);
      }
    });
  }

  it("truncates toward zero above free (C division, not floor)", () => {
    // (free - points) / step is negative here: C truncation gives 0 where
    // Math.floor would give -1, so 121 points cost exactly one level.
    expect(levelDelta(scale2, true, 121)).toBe(-1);
    expect(levelDelta(scale2, true, 159)).toBe(-1);
    expect(levelDelta(scale2, true, 160)).toBe(-2);
  });
});

// ------------------------------------------------------------------ failThrow

/** A RoundView with a chosen house and trump, ready for direct calls. */
function bareRound(house: HouseRules, rank: number, suit: number): RoundView {
  const R = emptyRoundView();
  R.H = house;
  R.S = computeScale(house, R.d);
  R.T = new Trump(rank, suit, policyFromHouse(house));
  R.n = 4;
  return R;
}

describe("failThrow", () => {
  it("keeps only the failed unit, fines with throw_penalty and marks known", () => {
    const house = { ...defaultHouseRules(), throw_penalty: true };
    const R = bareRound(house, 0, 1);
    R.leader = 0;
    R.turn = 0;
    // Pair of 5-spades plus a single 7-spades. decompose lists units
    // ascending by w * len, so the single is unit 0 and the pair unit 1.
    const cards = [3, 3, 5];
    formatFromPlay(R.T, cards, R.lead);
    expect(R.lead.nu).toBe(2);
    expect(R.lead.u[0]).toEqual({ w: 1, len: 1, c: [5] });
    expect(R.lead.u[1]).toEqual({ w: 2, len: 1, c: [3] });
    const kept = failThrow(R, cards, 0);
    expect(kept).toEqual([5]);
    expect(R.thrown).toBe(2);
    expect(R.fines[0]).toBe(10);
    // Everyone saw the whole offer; the kept card is decremented when played.
    expect(R.known[0][3]).toBe(2);
    expect(R.known[0][5]).toBe(1);
    expect(R.lead.nu).toBe(1);
    expect(R.lead.size).toBe(1);
    expect(R.lead.u[0]).toEqual({ w: 1, len: 1, c: [5] });
  });

  it("assesses no fine without throw_penalty", () => {
    const R = bareRound(defaultHouseRules(), 0, 1);
    R.leader = 0;
    const cards = [3, 3, 5];
    formatFromPlay(R.T, cards, R.lead);
    // Unit 1 is the pair: kept whole, the single 7 is thrown away.
    const kept = failThrow(R, cards, 1);
    expect(kept).toEqual([3, 3]);
    expect(R.fines[0]).toBe(0);
    expect(R.thrown).toBe(1);
    expect(R.lead.u[0]).toEqual({ w: 2, len: 1, c: [3] });
    expect(R.lead.size).toBe(2);
  });

  it("keeps a tractor unit whole when it is the failed unit", () => {
    const R = bareRound(defaultHouseRules(), 0, 1);
    R.leader = 2;
    // Two consecutive pairs of spades plus a single: a tractor and a single.
    const cards = [3, 3, 4, 4, 7];
    formatFromPlay(R.T, cards, R.lead);
    expect(R.lead.nu).toBe(2);
    const tractor = R.lead.u.findIndex((u) => u.len === 2);
    expect(tractor).toBeGreaterThanOrEqual(0);
    const kept = failThrow(R, cards, tractor);
    expect(kept.slice().sort((a, b) => a - b)).toEqual([3, 3, 4, 4]);
    expect(R.thrown).toBe(1);
    expect(R.lead.u[0].w).toBe(2);
    expect(R.lead.u[0].len).toBe(2);
    expect(R.lead.size).toBe(4);
    expect(R.fines[2]).toBe(0);
  });

  it("rainbow failure keeps only the cards of the failed unit's rank", () => {
    const house = { ...defaultHouseRules(), rainbow: 4 };
    const R = bareRound(house, 0, -1);
    R.leader = 1;
    // Four 5s and four 7s, one per suit: a two-unit rainbow.
    const cards = [3, 16, 29, 42, 5, 18, 31, 44];
    formatFromPlay(R.T, cards, R.lead);
    expect(R.lead.suit).toBe(RAINBOW);
    expect(R.lead.nu).toBe(2);
    const kept = failThrow(R, cards, 0);
    expect(kept.slice().sort((a, b) => a - b)).toEqual([3, 16, 29, 42]);
    expect(kept.every((c) => c % 13 === 3)).toBe(true);
    expect(R.thrown).toBe(4);
    expect(R.lead.suit).toBe(RAINBOW);
    expect(R.lead.nu).toBe(1);
    expect(R.lead.size).toBe(4);
    // The thrown-away sevens are known to the leader.
    for (const c of [5, 18, 31, 44]) expect(R.known[1][c]).toBe(1);
  });
});

// ---------------------------------------------------------------- finishRound

/** A RoundView at the last trick's end, with a chosen last lead and kitty. */
function endRound(
  house: HouseRules,
  decks: number,
  opts: {
    winnerTeam?: number;
    lead?: Format;
    kittyPoints?: number[];
    early?: boolean;
    jack?: number;
    rank?: number;
    ff?: boolean;
    nf?: number;
    teams?: number[];
    pts?: number[];
  } = {},
): RoundView {
  const R = bareRound(house, opts.rank ?? 0, 1);
  R.d = decks;
  R.S = computeScale(house, decks);
  R.n = 4;
  R.ff = opts.ff ?? false;
  R.nf = opts.nf ?? 0;
  R.rank = opts.rank ?? 0;
  R.team = Int8Array.from(opts.teams ?? [1, 0, 1, 0]);
  R.winner = 3;
  R.leader = 1;
  R.lead = opts.lead ?? emptyFormat();
  R.jack = opts.jack ?? 0;
  R.early = opts.early ?? false;
  R.pts = (opts.pts ?? [0, 0, 0, 0]).slice();
  for (let i = 0; i < 4; i++) R.pts[i] = R.pts[i] ?? 0;
  R.fines = [0, 0, 0, 0];
  for (const c of opts.kittyPoints ?? []) R.kitty[c] += 1;
  return R;
}

describe("finishRound", () => {
  // Same configuration as the power-off / power-on fixture scenarios: kitty
  // worth 70 points, last lead a triple (big = 3), attackers win the trick.
  const kitty = [16, 21, 24, 42, 47, 11, 34, 37]; // 70 points
  const triple: Format = {
    suit: 0,
    size: 3,
    nu: 1,
    u: [{ w: 3, len: 1, c: [4] }],
  };

  it("kitty bonus without power is k * 2 * big", () => {
    const R = endRound(defaultHouseRules(), 3, {
      lead: triple,
      kittyPoints: kitty,
    });
    finishRound(R);
    expect(R.bonus).toBe(420);
    expect(R.att).toBe(420);
    expect(R.phase).toBe("done");
  });

  it("kitty bonus with power is k * 2^big", () => {
    const house = { ...defaultHouseRules(), power: true };
    const R = endRound(house, 3, { lead: triple, kittyPoints: kitty });
    finishRound(R);
    expect(R.bonus).toBe(560);
    expect(R.att).toBe(560);
  });

  it("pays no kitty bonus when the defenders won the last trick or early", () => {
    const R = endRound(defaultHouseRules(), 3, {
      lead: triple,
      kittyPoints: kitty,
      teams: [1, 0, 1, 0],
      winnerTeam: 1,
    });
    R.winner = 0; // team 1: defending
    finishRound(R);
    expect(R.bonus).toBe(0);
    const E = endRound(defaultHouseRules(), 3, {
      lead: triple,
      kittyPoints: kitty,
      early: true,
    });
    finishRound(E);
    expect(E.bonus).toBe(0);
    expect(E.early).toBe(true);
  });

  it("sets defended, delta and the rank-jack fall", () => {
    // Mirror of the jacks-fallen fixture: rank jack, the attackers won the
    // last trick with a single jack, kitty worth 60, big = 1.
    const house = { ...defaultHouseRules(), jacks: true };
    const R = endRound(house, 2, {
      rank: 9,
      jack: 2,
      lead: { suit: 1, size: 1, nu: 1, u: [{ w: 1, len: 1, c: [13] }] },
      kittyPoints: [3, 3, 8, 8, 11, 11, 20, 21],
    });
    R.winner = 1; // team 0: attacking, won with the single jack
    finishRound(R);
    expect(R.bonus).toBe(120);
    expect(R.att).toBe(120);
    expect(R.defended).toBe(false);
    expect(R.delta).toBe(-1);
    expect(R.fallen).toBe(true);
    // Without the jack record there is no fall.
    const N = endRound(house, 2, { rank: 9, jack: 0 });
    N.winner = 1;
    finishRound(N);
    expect(N.fallen).toBe(false);
  });

  it("adds the finding-friends bonus level when few friends joined", () => {
    const house = { ...defaultHouseRules(), bonus: true };
    const R = endRound(house, 2, {
      ff: true,
      nf: 1,
      teams: [1, 0, 0, 0], // only the landlord defending: 1 < nf + 1
      pts: [0, 0, 0, 0],
    });
    R.winner = 0;
    finishRound(R);
    expect(R.defended).toBe(true);
    // att 0 at 2 decks: levelDelta gives 3, plus the bonus level.
    expect(R.delta).toBe(4);
    // With the named friend joined (2 defenders = nf + 1) there is none.
    const F = endRound(house, 2, {
      ff: true,
      nf: 1,
      teams: [1, 1, 0, 0],
    });
    F.winner = 0;
    finishRound(F);
    expect(F.defended).toBe(true);
    expect(F.delta).toBe(3);
  });

  it("clamps delta to +/-100 even uncapped", () => {
    const house = { ...defaultHouseRules(), uncapped: true };
    const R = endRound(house, 2, {
      lead: triple,
      kittyPoints: kitty,
      pts: [0, 0, 0, 5000],
    });
    finishRound(R);
    expect(R.delta).toBe(-100);
  });
});

// ------------------------------------------------------------------- outcome

describe("outcome", () => {
  /** A finished RoundView with the given scoring fields. */
  function scored(opts: {
    team: number;
    need?: number;
    att: number;
    delta: number;
    defended: boolean;
    fallen?: boolean;
  }): RoundView {
    const R = bareRound(defaultHouseRules(), 0, 1);
    R.n = 4;
    R.S = { step: 40, need: opts.need ?? 80, free: 120, even: 0 };
    R.team = Int8Array.from([0, 0, 0, 0]);
    R.team[0] = opts.team;
    R.att = opts.att;
    R.delta = opts.delta;
    R.defended = opts.defended;
    R.fallen = opts.fallen ?? false;
    R.phase = "done";
    return R;
  }

  // Expected values simulated with C float semantics (numpy float32): side
  // and half are C floats, out[1]'s multiply is float and its division by 3.0
  // double, out[2]'s subtraction and division are float while its clamp and
  // final multiply are double; each store rounds to float32. outcome is
  // cdef-only in the engine, so these come from the simulation, not a dump.
  const cases: [
    string,
    Parameters<typeof scored>[0],
    [number, number, number],
  ][] = [
    [
      "defending seat wins when defended",
      { team: 1, att: 60, delta: 1, defended: true },
      [1.0, 0.3333333432674408, 0.25],
    ],
    [
      "attacking seat loses when defended",
      { team: 0, att: 60, delta: 1, defended: true },
      [-1.0, -0.3333333432674408, -0.25],
    ],
    [
      "defending seat loses when not defended",
      { team: 1, att: 100, delta: -1, defended: false },
      [-1.0, -0.3333333432674408, -0.25],
    ],
    [
      "attacking seat wins when not defended",
      { team: 0, att: 100, delta: -1, defended: false },
      [1.0, 0.3333333432674408, 0.25],
    ],
    [
      "fallen costs the defending seat five levels",
      { team: 1, att: 60, delta: 3, defended: true, fallen: true },
      [1.0, -1.6666666269302368, 0.25],
    ],
    [
      "fallen benefits the attacking seat",
      { team: 0, att: 60, delta: 3, defended: true, fallen: true },
      [-1.0, 1.6666666269302368, -0.25],
    ],
    [
      "levels clamp at five and points at one",
      { team: 1, att: 0, delta: 2, defended: true },
      [1.0, 0.6666666865348816, 1.0],
    ],
    [
      "deep in enemy territory",
      { team: 1, att: 200, delta: -3, defended: false },
      [-1.0, -1.0, -1.0],
    ],
    [
      "even points give signed zeros",
      { team: 0, need: 120, att: 120, delta: 0, defended: true },
      [-1.0, -0.0, -0.0],
    ],
    [
      "fractional points ratio",
      { team: 1, need: 40, att: 39, delta: 3, defended: true },
      [1.0, 1.0, 0.02500000037252903],
    ],
  ];

  for (const [label, opts, want] of cases) {
    it(label, () => {
      const got = outcome(scored(opts), 0);
      for (let i = 0; i < 3; i++) {
        // === treats -0 and +0 as equal; Object.is catches everything else.
        expect(got[i] === want[i] || Object.is(got[i], want[i])).toBe(true);
      }
    });
  }

  it("signs flip between attack and defend seats", () => {
    const base = { att: 50, delta: 2, defended: true };
    const defend = outcome(scored({ ...base, team: 1 }), 0);
    const attack = outcome(scored({ ...base, team: 0 }), 0);
    expect(defend[0]).toBe(1);
    expect(attack[0]).toBe(-1);
    expect(defend[1]).toBe(-attack[1]);
    expect(defend[2]).toBe(-attack[2]);
  });
});

// ---------------------------------------------------------------- endTrickFull

describe("endTrickFull", () => {
  it("records the jack only for a single rank-jack winning play", () => {
    const R = bareRound({ ...defaultHouseRules(), jacks: true }, 9, 0);
    R.n = 4;
    R.team = Int8Array.from([1, 0, 1, 0]);
    R.leader = 0;
    R.winner = 1;
    R.played = 4;
    R.tpts = 0;
    R.hn = [0, 0, 0, 0];
    R.plays[1] = [35]; // a single jack of diamonds (rank 9)
    R.plays[0] = [13];
    R.plays[2] = [14];
    R.plays[3] = [15];
    endTrickFull(R);
    expect(R.jack).toBe(2);
    expect(R.tricks).toBe(1);
    expect(R.phase).toBe("done");
    // A multi-card winning play records no jack.
    const M = bareRound({ ...defaultHouseRules(), jacks: true }, 9, 0);
    M.n = 4;
    M.team = Int8Array.from([1, 0, 1, 0]);
    M.leader = 0;
    M.winner = 1;
    M.played = 4;
    M.hn = [1, 1, 1, 1];
    M.plays[1] = [35, 35];
    endTrickFull(M);
    expect(M.jack).toBe(0);
    expect(M.phase).toBe("play");
    expect(M.leader).toBe(1);
    expect(M.turn).toBe(1);
    expect(M.played).toBe(0);
    expect(M.plays.every((p) => p.length === 0)).toBe(true);
  });

  it("reveals unrevealed teams as attacking once every call is answered", () => {
    const R = bareRound(defaultHouseRules(), 5, -1);
    R.n = 4;
    R.ff = true;
    R.nf = 1;
    R.called = 1;
    R.fcard = [0];
    R.fskip = [0];
    R.fseat = [-1];
    R.team = Int8Array.from([1, -1, -1, -1]);
    R.leader = 0;
    R.winner = 0;
    R.played = 4;
    R.hn = [1, 1, 1, 1];
    R.plays[0] = [1];
    R.plays[1] = [0]; // seat 1 plays the called card: joins the defenders
    R.plays[2] = [2];
    R.plays[3] = [3];
    endTrickFull(R);
    expect(R.fseat[0]).toBe(1);
    expect(Array.from(R.team.slice(0, 4))).toEqual([1, 1, 0, 0]);
  });

  it("single_join lets a defending seat's friend card not count", () => {
    const house = { ...defaultHouseRules(), single_join: true };
    const R = bareRound(house, 5, -1);
    R.n = 4;
    R.ff = true;
    R.nf = 1;
    R.called = 1;
    R.fcard = [0];
    R.fskip = [0];
    R.fseat = [-1];
    R.team = Int8Array.from([1, -1, -1, -1]);
    R.leader = 0;
    R.winner = 0;
    R.played = 4;
    R.hn = [1, 1, 1, 1];
    R.plays[0] = [0, 0]; // the landlord leads a pair containing the call
    R.plays[1] = [1];
    R.plays[2] = [2];
    R.plays[3] = [3];
    endTrickFull(R);
    // The landlord is already defending, so the call stays open and the
    // remaining seats are revealed only when the round runs out of cards.
    expect(R.fseat[0]).toBe(-1);
    expect(Array.from(R.team.slice(0, 4))).toEqual([1, -1, -1, -1]);
  });
});

// ------------------------------------------------------------------ cardPoints

describe("sanity: cardPoints used by the scoring", () => {
  it("counts fives, tens and kings", () => {
    expect(cardPoints(3)).toBe(5);
    expect(cardPoints(8)).toBe(10);
    expect(cardPoints(11)).toBe(10);
    expect(cardPoints(0)).toBe(0);
    expect(cardPoints(52)).toBe(0);
    expect(NCARD).toBe(54);
    expect(NES).toBe(5);
  });
});
