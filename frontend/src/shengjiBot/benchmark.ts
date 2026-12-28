/**
 * Upload-time benchmark for Shengji-Bot models: measures decision latency
 * (ms per move) on synthetic but realistic situations so users can see how
 * fast a model responds before adding it to a lobby, plus its memory
 * footprint.
 */

import { ShengjiBotModel, padModelToCurrent } from "./net";
import {
  RoundView,
  emptyRoundView,
  computeTrick,
  applyPlayTrackers,
} from "./round";
import { Trump, NCARD, cardPoints, emptyFormat, formatFromPlay } from "./rules";
import { scorePlays, choosePlay, Rng } from "./agent";

export interface BenchmarkResult {
  /** Average wall time for one full play decision (candidate generation + scoring). */
  msPerMove: number;
  /** Worst single decision time observed. */
  maxMsPerMove: number;
  /** Average number of candidates scored per decision. */
  candidatesPerMove: number;
  /** Number of decisions measured. */
  decisions: number;
  /**
   * Average wall time for one play decision WITH look-ahead search, for models
   * with meta.worlds > 0 (null for network-only models). Measured on a subset
   * of the situations to keep the upload check quick.
   */
  searchMsPerMove: number | null;
  /** Worst single search decision time observed (null when not measured). */
  searchMaxMsPerMove: number | null;
  /** Weight memory in bytes (float32 parameters). */
  memoryBytes: number;
  /** Total network parameters. */
  parameterCount: number;
}

/** Deterministic PRNG (mulberry32) so benchmarks are reproducible. */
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

/**
 * Builds a synthetic mid-game situation: 4 players, 2 decks, a few tricks
 * already played, deterministic cards. Good enough to exercise the full
 * decision path (candidate generation, state/action encoding, net forwards).
 */
function syntheticSituation(seed: number, tricksPlayed: number): RoundView {
  const rand = mulberry32(seed);
  const R = emptyRoundView();
  R.n = 4;
  R.d = 2;
  R.ff = false;
  R.phase = "play";
  R.rank = 2;
  R.landlord = 0;
  R.ncards = NCARD * 2;
  R.ksize = 8;
  R.buried = 8;
  R.drawn = R.ncards - 8;
  R.T = new Trump(2, 0); // rank three, spades trump
  for (let s = 0; s < 4; s++) {
    R.hand[s] = new Uint8Array(NCARD);
    R.by[s] = new Uint8Array(NCARD);
    R.known[s] = new Uint8Array(NCARD);
    R.voids[s] = new Int8Array(5);
    R.nopair[s] = new Int8Array(5);
    R.team[s] = s % 2 === 0 ? 1 : 0;
  }
  R.plays = [[], [], [], []];
  R.burier = 0; // the landlord buried the kitty, as in a real first trick
  // Deal: everyone gets 25 cards, kitty 8 — the whole deck is accounted for,
  // so sampled worlds never leave cards unplaceable.
  const deck: number[] = [];
  for (let c = 0; c < NCARD; c++) {
    deck.push(c, c);
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  let idx = 0;
  for (let s = 0; s < 4; s++) {
    for (let k = 0; k < 25; k++) {
      R.hand[s][deck[idx++]] += 1;
      R.hn[s] += 1;
    }
  }
  for (let k = 0; k < 8; k++) {
    R.kitty[deck[idx++]] += 1;
  }
  // Play a few tricks with simple legal-ish leads so trackers are populated.
  R.leader = 0;
  R.turn = 0;
  R.winner = 0;
  for (let t = 0; t < tricksPlayed; t++) {
    const trick: [number, number[]][] = [];
    for (let s = 0; s < 4; s++) {
      // Each player leads/follows their lowest remaining card.
      let card = -1;
      for (let c = 0; c < NCARD; c++) {
        if (R.hand[s][c] > 0) {
          card = c;
          break;
        }
      }
      if (card < 0) break;
      R.hand[s][card] -= 1;
      R.hn[s] -= 1;
      trick.push([s, [card]]);
    }
    if (trick.length === 0) break;
    const lead = emptyFormat();
    formatFromPlay(R.T, trick[0][1], lead);
    for (let i = 0; i < trick.length; i++) {
      applyPlayTrackers(R, lead, trick[i][0], trick[i][1], i === 0);
      R.tpts += trick[i][1].reduce((a, c) => a + cardPoints(c), 0);
    }
    R.pts[trick[0][0]] += R.tpts;
    R.tpts = 0;
    R.leader = trick[0][0];
  }
  computeTrick(R, []);
  R.leader = 0;
  R.turn = 0;
  R.winner = 0;
  return R;
}

/**
 * Measures decision latency over several synthetic situations. Returns
 * average and worst ms per move plus model size facts.
 *
 * The model is padded to the current feature format first, exactly as
 * shengjiBotPolicy runs it, so an uploaded older-format model is benchmarked
 * on the same footing as it will play (and the format-5 encoders' vectors fit
 * its first layer). The reported size facts are the padded model's, i.e. what
 * actually runs in the browser.
 */
export function benchmarkModel(model: ShengjiBotModel): BenchmarkResult {
  const padded = padModelToCurrent(model);
  const situations = [
    syntheticSituation(11, 0),
    syntheticSituation(22, 2),
    syntheticSituation(33, 5),
    syntheticSituation(44, 8),
  ];
  let total = 0;
  let max = 0;
  let candidates = 0;
  let decisions = 0;
  for (const R of situations) {
    // Warm-up call to avoid measuring JIT warmup in the first decision.
    scorePlays(R, padded, R.turn);
    const t0 = performance.now();
    const { cands } = scorePlays(R, padded, R.turn);
    const dt = performance.now() - t0;
    total += dt;
    max = Math.max(max, dt);
    candidates += cands.length;
    decisions += 1;
  }
  // Search latency for models that run look-ahead search, on two situations
  // (a full search decision costs hundreds of ms, so keep the check quick).
  let searchMs: number | null = null;
  let searchMax: number | null = null;
  if (padded.meta.worlds > 0) {
    let searchTotal = 0;
    let searchWorst = 0;
    let searchDecisions = 0;
    for (let i = 0; i < 2; i++) {
      const R = situations[i];
      const rng = new Rng(1234 + i);
      choosePlay(R, padded, R.turn, 0, rng); // warm-up (JIT + first deal)
      const t0 = performance.now();
      choosePlay(R, padded, R.turn, 0, rng);
      const dt = performance.now() - t0;
      searchTotal += dt;
      searchWorst = Math.max(searchWorst, dt);
      searchDecisions += 1;
    }
    searchMs = searchTotal / searchDecisions;
    searchMax = searchWorst;
  }
  const parameterCount =
    padded.play.parameterCount() +
    padded.setup.parameterCount() +
    (padded.belief?.parameterCount() ?? 0);
  return {
    msPerMove: total / decisions,
    maxMsPerMove: max,
    candidatesPerMove: candidates / decisions,
    decisions,
    searchMsPerMove: searchMs,
    searchMaxMsPerMove: searchMax,
    memoryBytes: padded.memoryBytes,
    parameterCount,
  };
}

/** Human-readable byte size. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

/** Performance and memory warnings for the UI. */
export interface BenchmarkWarnings {
  slow: boolean;
  verySlow: boolean;
  memoryHeavy: boolean;
  memoryHuge: boolean;
  /** Look-ahead search pushes a move past ~2 s on this machine. */
  searchSlow: boolean;
  /** Look-ahead search pushes a move past ~5 s on this machine. */
  searchVerySlow: boolean;
}

export function benchmarkWarnings(
  result: BenchmarkResult,
  worlds: number,
): BenchmarkWarnings {
  const searchMs = result.searchMsPerMove;
  return {
    slow: result.msPerMove > 250,
    verySlow: result.msPerMove > 1000,
    memoryHeavy: result.memoryBytes > 100 * 1024 * 1024,
    memoryHuge: result.memoryBytes > 500 * 1024 * 1024,
    searchSlow: worlds > 0 && searchMs !== null && searchMs > 2000,
    searchVerySlow: worlds > 0 && searchMs !== null && searchMs > 5000,
  };
}
