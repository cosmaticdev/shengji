/**
 * Shared helpers for validating the shengjiBot ports against the NEW (format-5)
 * Cython engine's ground-truth fixtures in testdata/.
 *
 * format5_engine.json (gen_engine5_gt.py) holds play-phase positions across
 * house rules; each carries a flat state that roundFromFlatState rebuilds, plus
 * the candidate list and the state/play feature vectors at every tier.
 * format5_rules.json (gen_rules5_gt.py) holds Rules API cases.
 */

import * as fs from "fs";
import * as path from "path";

import { HouseRules } from "./house";
import { FlatState, RoundView, roundFromFlatState } from "./round";

export interface Engine5Tier {
  state_features_seat: number;
  state_features: number[];
  candidates: number[][];
  play_features: number[][];
}

export interface Engine5Position {
  id: string;
  flat: FlatState;
  tiers: Record<string, Engine5Tier>;
}

/** One _make_deck case from format5_deck.json (gen_deck5_gt.py). */
export interface Engine5DeckCase {
  id: string;
  house: HouseRules;
  players: number;
  decks: number;
  ranks: number[];
  landlord: number;
  finding_friends: boolean;
  copies?: number[];
  ncards?: number;
  total?: number;
  ksize?: number;
  error?: string;
  /** Which engine check rejected it: read_house's own, or _make_deck's. */
  stage?: "read_house" | "make_deck";
}

function readJson<T>(name: string): T {
  const dir = path.join(__dirname, "testdata");
  return JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8")) as T;
}

/** Loads the format-5 engine positions (play phase, across house rules). */
export function loadEngine5(): Engine5Position[] {
  const doc = readJson<{
    positions: {
      id: string;
      flat: FlatState;
      tiers: Record<string, Engine5Tier>;
    }[];
  }>("format5_engine.json");
  return doc.positions.map((p) => ({
    id: p.id,
    flat: p.flat,
    tiers: p.tiers,
  }));
}

/** Loads the _make_deck ground truth (gen_deck5_gt.py). */
export function loadDeck5(): Engine5DeckCase[] {
  return readJson<{ cases: Engine5DeckCase[] }>("format5_deck.json").cases;
}

/** Builds the RoundView for a format-5 position. */
export function roundFromPosition(pos: Engine5Position): RoundView {
  return roundFromFlatState(pos.flat);
}

/** First index where two byte vectors differ, or null when identical. */
export function firstDiff(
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
