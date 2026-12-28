/**
 * Proves the agent.ts decision-flow port (format 5) byte-exact against the
 * NEW Cython engine's ground truth in testdata/format5_agent.json (dumped by
 * gen_agent5_gt.py), with positions from format5_engine.json.
 *
 * - rng: the splitmix64 Rng port matches raw rnd / rnd_unit / rnd_below
 *   streams exactly.
 * - play: choosePlay's chosen cards match the engine exactly on all 162
 *   format5_engine.json positions x 6 levels (tiers 1..5; level5/6 replay
 *   network-only through choosePlay's search=false toggle, the engine's
 *   Model.agent(search=False) — the browser's default path instead runs the
 *   lite search of search.ts, covered by search.test.ts), and the ranked
 *   scores match within float summation-order tolerance.
 * - old_play: old format-3 models, padded to the current format exactly as
 *   shengjiBotPolicy pads them, decide identically to the engine loading the
 *   same files (which zero-pads at load time).
 * - setup: chooseBid / chooseBury / chooseCall match exactly on driven and
 *   constructed draw / steal / bury / call positions — including a burier who
 *   is not the landlord, every friend_cards rule, and open-seat bidding —
 *   first decision everywhere and the full bury/call sequences on the
 *   constructed positions.
 * - fines: failed-throw positions with throw-penalty fines on the board
 *   rebuild byte-exactly at tiers 1..4 (state features) and decide exactly for
 *   levels 1..5. Tier 5 / level 6 is skipped: a failed throw shows the
 *   returned cards (engine `known[]`), which the flat format does not record,
 *   and `known` feeds only the tier-5 block.
 * - eps: with eps > 0 a seeded Rng reproduces the engine's exact choices
 *   (one rnd_unit gate draw, then rnd_below(n)); eps = 0 consumes no draws.
 *
 * Decisions (argmax) are compared exactly; scores within tolerance, because
 * the engine accumulates in float32 with a fixed summation tree while this
 * port accumulates in float64 (see net5.test.ts).
 */

import * as fs from "fs";
import * as path from "path";

import { parseNpz } from "./npz";
import { modelFromNpz, padModelToCurrent, ShengjiBotModel } from "./net";
import {
  Rng,
  choosePlay,
  chooseBid,
  chooseBury,
  chooseCall,
  scorePlays,
} from "./agent";
import { RoundView, FlatState, roundFromFlatState, PLAY_STATE } from "./round";
import { createContext, encodeState } from "./features";
import { firstDiff, loadEngine5 } from "./testutil";

interface PlayEntry {
  id: string;
  level: string;
  choice: number[];
  ranked: [number[], number][];
}

interface SetupEntry {
  id: string;
  kind: string;
  phase: string;
  flat: FlatState;
  decisions: Record<string, number[] | number[][] | null>;
}

interface OldPlayEntry {
  id: string;
  level: string;
  choice: number[];
}

interface EpsEntry {
  id: string;
  level: string;
  eps: number;
  seed: number;
  kind: string;
  choice?: number[];
  chain?: { id: string; choice: number[] }[];
}

interface RngEntry {
  seed: number;
  kind: string;
  n?: number;
  values: (number | string)[];
}

interface FinesEntry {
  id: string;
  flat: FlatState;
  state_features: Record<string, number[]>;
  state_features_seat: number;
  decisions: Record<string, number[]>;
}

interface AgentFixture {
  meta: {
    levels: Record<string, { tier: number; goal: number[]; worlds: number }>;
  };
  play: PlayEntry[];
  setup: SetupEntry[];
  old_play: OldPlayEntry[];
  fines: FinesEntry[];
  eps: EpsEntry[];
  rng: RngEntry[];
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "testdata", "format5_agent.json"),
    "utf-8",
  ),
) as AgentFixture;

const NEW_LEVELS = ["level1", "level2", "level3", "level4", "level5", "level6"];
const OLD_LEVELS = ["old1", "old3", "old5"];

/** Score tolerance: absorbs float32-tree vs float64 accumulation order. */
const TOL_ABS = 2e-5;
const TOL_REL = 2e-4;
const TEST_TIMEOUT = 300000;

const sortCards = (cards: number[]): number[] =>
  [...cards].sort((a, b) => a - b);
const key = (cards: number[]): string => sortCards(cards).join(",");

const models = new Map<string, ShengjiBotModel>();

async function loadModel(name: string): Promise<ShengjiBotModel> {
  // "oldN" is the old format-3 testdata/levelN.npz; "levelN" is the current
  // format-5 static/models/levelN.npz.
  const file = name.startsWith("old")
    ? path.join(__dirname, "testdata", `level${name.slice(3)}.npz`)
    : path.join(__dirname, "..", "..", "static", "models", `${name}.npz`);
  const parsed = await parseNpz(new Uint8Array(fs.readFileSync(file)));
  // Pad exactly as shengjiBotPolicy does at policy-construction time.
  return padModelToCurrent(modelFromNpz(parsed));
}

/** A scratch copy for planning multi-card bury/call sequences, as the engine
 * plans on a Round copy. Only the fields the setup encoders read are copied. */
function scratchView(R: RoundView): RoundView {
  return {
    ...R,
    hand: R.hand.map((h) => h.slice()),
    kitty: R.kitty.slice(),
    hn: R.hn.slice(),
    fcard: R.fcard.slice(),
    fskip: R.fskip.slice(),
    fseat: R.fseat.slice(),
  };
}

/** game.pyx's apply_bury, for replaying a bury plan on a scratch view. */
function applyBuryScratch(R: RoundView, card: number): void {
  R.hand[R.burier][card] -= 1;
  R.hn[R.burier] -= 1;
  R.kitty[card] += 1;
  R.buried += 1;
}

/** game.pyx's apply_call, for replaying a friend-call plan on a scratch view. */
function applyCallScratch(R: RoundView, card: number, skip: number): void {
  R.fcard.push(card);
  R.fskip.push(skip);
  R.fseat.push(-1);
  R.called += 1;
}

let worstQ = 0;
let playChecked = 0;
let setupChecked = 0;
let seqChecked = 0;
let epsChecked = 0;

beforeAll(async () => {
  for (const name of [...NEW_LEVELS, ...OLD_LEVELS]) {
    models.set(name, await loadModel(name));
  }
}, TEST_TIMEOUT);

describe("agent port vs NEW engine ground truth (format 5)", () => {
  const positions = loadEngine5();
  const flatById = new Map(positions.map((p) => [p.id, p.flat]));

  it("reproduces the splitmix64 streams exactly", () => {
    for (const entry of fixture.rng) {
      const rng = new Rng(entry.seed);
      if (entry.kind === "rnd") {
        for (const v of entry.values) {
          expect(rng.rnd().toString()).toBe(v);
        }
      } else if (entry.kind === "unit") {
        for (const v of entry.values) {
          expect(rng.rndUnit()).toBe(v);
        }
      } else if (entry.kind === "below") {
        for (const v of entry.values) {
          expect(rng.rndBelow(entry.n as number)).toBe(v);
        }
      }
    }
  });

  it(
    "matches choosePlay decisions and scores on every play position x level",
    () => {
      const failures: string[] = [];
      for (const entry of fixture.play) {
        const flat = flatById.get(entry.id);
        const model = models.get(entry.level);
        if (!flat || !model) {
          failures.push(`${entry.id}/${entry.level}: missing flat or model`);
          continue;
        }
        const R = roundFromFlatState(flat);
        const seat = flat.turn;
        const chosen = choosePlay(R, model, seat, 0, undefined, false);
        playChecked += 1;
        if (key(chosen) !== key(entry.choice)) {
          if (failures.length < 15) {
            failures.push(
              `${entry.id}/${entry.level}: chose ${key(chosen)} expected ${key(entry.choice)}`,
            );
          }
          continue;
        }
        // Scores: compare each candidate's q within tolerance.
        const { cands, q } = scorePlays(R, model, seat);
        const qByKey = new Map(cands.map((c, i) => [key(c), q[i]]));
        for (const [cards, eq] of entry.ranked) {
          const tq = qByKey.get(key(cards));
          if (tq === undefined) {
            if (failures.length < 15) {
              failures.push(
                `${entry.id}/${entry.level}: missing candidate ${key(cards)}`,
              );
            }
            continue;
          }
          const diff = Math.abs(tq - eq);
          worstQ = Math.max(worstQ, diff);
          if (diff > TOL_ABS + TOL_REL * Math.abs(eq) && failures.length < 15) {
            failures.push(
              `${entry.id}/${entry.level}: q[${key(cards)}] ${tq} vs ${eq} (diff ${diff})`,
            );
          }
        }
      }
      if (failures.length) console.log(failures.join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "matches old format-3 models padded to the current format",
    () => {
      const failures: string[] = [];
      for (const entry of fixture.old_play) {
        const flat = flatById.get(entry.id);
        const model = models.get(entry.level);
        if (!flat || !model) {
          failures.push(`${entry.id}/${entry.level}: missing flat or model`);
          continue;
        }
        const R = roundFromFlatState(flat);
        const chosen = choosePlay(R, model, flat.turn, 0, undefined, false);
        if (key(chosen) !== key(entry.choice)) {
          if (failures.length < 15) {
            failures.push(
              `${entry.id}/${entry.level}: chose ${key(chosen)} expected ${key(entry.choice)}`,
            );
          }
        }
      }
      if (failures.length) console.log(failures.join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "matches chooseBid / chooseBury / chooseCall on setup positions",
    () => {
      const failures: string[] = [];
      for (const entry of fixture.setup) {
        for (const level of NEW_LEVELS) {
          const model = models.get(level);
          const expected = entry.decisions[level];
          if (!model || expected === undefined) continue;
          const R = roundFromFlatState(entry.flat);
          setupChecked += 1;
          const label = `${entry.id}/${level}`;
          if (entry.kind === "bid") {
            const choice = chooseBid(R, model, entry.flat.turn);
            const want = expected as number[] | null;
            const got = choice === null ? null : [choice.card, choice.count];
            if (JSON.stringify(got) !== JSON.stringify(want)) {
              if (failures.length < 15) {
                failures.push(
                  `${label}: bid ${JSON.stringify(got)} expected ${JSON.stringify(want)}`,
                );
              }
            }
          } else if (entry.kind === "bury") {
            const plan = expected as number[];
            const first = chooseBury(R, model);
            if (first !== plan[0]) {
              if (failures.length < 15) {
                failures.push(`${label}: bury ${first} expected ${plan[0]}`);
              }
            }
          } else if (entry.kind === "call") {
            const plan = expected as number[][];
            const first = chooseCall(R, model);
            if (first.card !== plan[0][0] || first.skip !== plan[0][1]) {
              if (failures.length < 15) {
                failures.push(
                  `${label}: call ${JSON.stringify(first)} expected ${JSON.stringify(plan[0])}`,
                );
              }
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
    "replays full bury and call sequences on the constructed positions",
    () => {
      const failures: string[] = [];
      for (const entry of fixture.setup) {
        if (!entry.id.startsWith("view-")) continue;
        for (const level of NEW_LEVELS) {
          const model = models.get(level);
          const expected = entry.decisions[level];
          if (!model || expected === undefined) continue;
          const label = `${entry.id}/${level}`;
          if (entry.kind === "bury") {
            const plan = expected as number[];
            const scratch = scratchView(roundFromFlatState(entry.flat));
            for (let i = 0; i < plan.length; i++) {
              const c = chooseBury(scratch, model);
              seqChecked += 1;
              if (c !== plan[i]) {
                failures.push(`${label}: bury[${i}] ${c} expected ${plan[i]}`);
                break;
              }
              applyBuryScratch(scratch, c);
            }
          } else if (entry.kind === "call") {
            const plan = expected as number[][];
            const scratch = scratchView(roundFromFlatState(entry.flat));
            for (let i = 0; i < plan.length; i++) {
              const choice = chooseCall(scratch, model);
              seqChecked += 1;
              if (choice.card !== plan[i][0] || choice.skip !== plan[i][1]) {
                failures.push(
                  `${label}: call[${i}] ${JSON.stringify(choice)} expected ${JSON.stringify(plan[i])}`,
                );
                break;
              }
              applyCallScratch(scratch, choice.card, choice.skip);
            }
          }
        }
      }
      if (failures.length) console.log(failures.slice(0, 15).join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    "reproduces failed-throw positions with fines on the board",
    () => {
      // A failed throw shows the returned cards (engine `known[]`), which the
      // flat format does not record; `known` feeds only the tier-5 block, so
      // these positions are exact at tiers 1..4 and for levels 1..5 (tiers
      // 1..4). Level 6 (tier 5) is skipped here.
      const failures: string[] = [];
      const fineLevels = NEW_LEVELS.filter((l) => l !== "level6");
      for (const entry of fixture.fines) {
        const R = roundFromFlatState(entry.flat);
        const seat = entry.state_features_seat;
        expect(entry.flat.fines?.some((f) => f > 0)).toBe(true);
        for (const tier of ["1", "2", "3", "4"]) {
          const x = new Uint8Array(PLAY_STATE);
          encodeState(R, seat, Number(tier), createContext(), x);
          const d = firstDiff(x, entry.state_features[tier]);
          if (d) {
            failures.push(
              `${entry.id} tier=${tier} state: first diff at ${d.index} expected ${d.expected} actual ${d.actual}`,
            );
          }
        }
        for (const level of fineLevels) {
          const model = models.get(level);
          const expected = entry.decisions[level];
          if (!model || !expected) continue;
          const chosen = choosePlay(R, model, seat, 0, undefined, false);
          if (key(chosen) !== key(expected)) {
            failures.push(
              `${entry.id}/${level}: chose ${key(chosen)} expected ${key(expected)}`,
            );
          }
        }
      }
      if (failures.length) console.log(failures.slice(0, 15).join("\n"));
      expect(failures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it("reproduces eps>0 decisions with a seeded RNG", () => {
    const failures: string[] = [];
    for (const entry of fixture.eps) {
      const model = models.get(entry.level);
      if (!model) continue;
      if (entry.kind === "play" && entry.choice) {
        const flat = flatById.get(entry.id);
        if (!flat) continue;
        const R = roundFromFlatState(flat);
        const rng = new Rng(entry.seed);
        const chosen = choosePlay(R, model, flat.turn, entry.eps, rng, false);
        epsChecked += 1;
        if (key(chosen) !== key(entry.choice)) {
          if (failures.length < 15) {
            failures.push(
              `${entry.id}/${entry.level} eps=${entry.eps} seed=${entry.seed}: chose ${key(chosen)} expected ${key(entry.choice)}`,
            );
          }
        }
      } else if (entry.kind === "chain" && entry.chain) {
        // One RNG stream across several decisions, as one engine Player does.
        const rng = new Rng(entry.seed);
        for (const step of entry.chain) {
          const flat = flatById.get(step.id);
          if (!flat) continue;
          const R = roundFromFlatState(flat);
          const chosen = choosePlay(R, model, flat.turn, entry.eps, rng, false);
          epsChecked += 1;
          if (key(chosen) !== key(step.choice)) {
            if (failures.length < 15) {
              failures.push(
                `chain/${entry.level} ${step.id}: chose ${key(chosen)} expected ${key(step.choice)}`,
              );
            }
          }
        }
      }
    }
    if (failures.length) console.log(failures.join("\n"));
    expect(failures).toEqual([]);
  });

  it("consumes no RNG draws when eps = 0", () => {
    const flat = flatById.get(fixture.play[0].id) as FlatState;
    const model = models.get("level1") as ShengjiBotModel;
    const R = roundFromFlatState(flat);
    const rngA = new Rng(5);
    const rngB = new Rng(5);
    choosePlay(R, model, flat.turn, 0, rngA);
    chooseBid(R, model, flat.turn, 0, rngA);
    // rngA must be untouched: its first draw equals a fresh stream's first draw.
    expect(rngA.rnd().toString()).toBe(rngB.rnd().toString());
  });

  afterAll(() => {
    console.log(
      `agent.test.ts: ${playChecked} play decisions + scores, ` +
        `${fixture.old_play.length} old-model decisions, ${setupChecked} setup ` +
        `decisions, ${seqChecked} sequence steps, ${fixture.fines.length} ` +
        `fines positions, ${epsChecked} eps decisions; worst q diff ${worstQ}`,
    );
  });
});
