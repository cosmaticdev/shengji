/**
 * Shared helpers for validating the shengjiBot ports against the Cython
 * engine's ground-truth fixtures in testdata/.
 */

import * as fs from "fs";
import * as path from "path";

import { FlatState } from "./round";

export interface GTTier {
  state_features_seat?: number;
  state_features: number[];
  candidates: number[][];
  n_candidates?: number;
  play_features_candidate_count?: number;
  play_features: number[][];
}

export interface GTPosition {
  id: string;
  phase: string;
  turn: number;
  players: number;
  decks: number;
  rank: number;
  landlord: number;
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
  tiers: Record<string, GTTier>;
}

export interface GTFollow {
  position_id: string;
  step: number;
  trick: [number, number[]][];
  turn: number;
  trick_winner: number;
  history: [number, number[]][];
  hands: number[][];
  kitty: number[];
  points: number[];
  teams: ("defend" | "attack" | null)[];
  tiers: Record<string, GTTier>;
}

export function loadGroundTruth(): {
  positions: GTPosition[];
  follow: GTFollow[];
} {
  const dir = path.join(__dirname, "testdata");
  const gt = JSON.parse(
    fs.readFileSync(path.join(dir, "ground_truth.json"), "utf-8"),
  ) as { play_positions: GTPosition[]; midgame_positions: GTPosition[] };
  const follow = JSON.parse(
    fs.readFileSync(path.join(dir, "follow_ground_truth.json"), "utf-8"),
  ) as GTFollow[];
  return {
    positions: [...gt.play_positions, ...gt.midgame_positions],
    follow,
  };
}

/** Maps a ground-truth position to the flat state roundFromFlatState expects. */
export function flatFromPosition(pos: GTPosition): FlatState {
  return {
    phase: pos.phase as FlatState["phase"],
    turn: pos.turn,
    players: pos.players,
    decks: pos.decks,
    rank: pos.rank,
    landlord: pos.landlord,
    finding_friends: pos.finding_friends,
    trump_suit: pos.trump_suit,
    top_bid: pos.top_bid,
    kitty_size: pos.kitty_size,
    teams: pos.teams,
    points: pos.points,
    hands: pos.hands,
    kitty: pos.kitty,
    trick: pos.trick,
    trick_winner: pos.trick_winner,
    calls: pos.calls,
    history: pos.history ?? [],
  };
}

/**
 * Maps a mid-trick follow situation to a flat state. The follow entry's
 * history includes the current trick's plays (they are the tail), so they are
 * split off; decks/rank/suit/landlord/friends come from the linked position.
 */
export function flatFromFollow(entry: GTFollow, linked: GTPosition): FlatState {
  const trickLen = entry.trick.length;
  const history = entry.history.slice(0, entry.history.length - trickLen);
  return {
    phase: "play",
    turn: entry.turn,
    players: entry.hands.length,
    decks: linked.decks,
    rank: linked.rank,
    landlord: linked.landlord,
    finding_friends: linked.finding_friends,
    trump_suit: linked.trump_suit,
    top_bid: linked.top_bid,
    kitty_size: entry.kitty.length,
    teams: entry.teams,
    points: entry.points,
    hands: entry.hands,
    kitty: entry.kitty,
    trick: entry.trick,
    trick_winner: entry.trick_winner,
    calls: linked.calls,
    history,
  };
}
