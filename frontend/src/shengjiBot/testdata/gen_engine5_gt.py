#!/usr/bin/env python3
"""Ground truth for the JS moves/features ports, format 5 (NEW engine).

Run with the NEW engine installed (venv-sjb5):
  C:/Users/cael/AppData/Local/Temp/venv-sjb5/Scripts/python.exe gen_engine5_gt.py

Writes format5_engine.json next to this script. For a spread of house rules
(default, protect, throw_win, tractor sizes, bombs, rainbow, jacks, steal,
scoring, special decks, larger tables) it deals from the house's own deck,
plays out tricks with safe (single-unit) leads so no throw ever fails, and dumps
per position: the flat state (enough to rebuild the RoundView), the candidate
list, and the state/play feature vectors, at every tier 1..5.

Only the play phase is dumped: state_features/play_features/candidates require
it, and the setup encoders (encode_bid/bury/call) are cdef-only in the engine.
Seeded, so re-running reproduces the file byte for byte.

Failed throws are deliberately avoided: a failed throw marks the returned cards
as `known`, which the flat fixture format cannot record (so leads are chosen
from single-unit candidates and a playout stops if a throw fails).
"""
import json
import os
import random
import zlib
from dataclasses import fields

from shengji_bot.engine.game import Table
from shengji_bot.engine.moves import candidates
from shengji_bot.engine.features import state_features, play_features, DIMS
from shengji_bot.house import HouseRules, PAGE, SITE

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format5_engine.json")

TIERS = [1, 2, 3, 4, 5]
MAX_PLAY_FEATURES = 16  # candidates per tier that get play_features dumped
PLAY_STATE = DIMS["play_state"]    # 1730
PLAY_ACTION = DIMS["play_action"]  # 270

# HouseRules fields held by the TS HouseRules interface (MATCH_ONLY excluded).
HOUSE_FIELDS = [
    "friends", "kitty", "power", "throw_penalty", "bonus", "uncapped",
    "single_join", "first_bidder", "bidding", "joker_bids", "reinforce",
    "kitty_bid", "friend_cards", "protect", "throw_win", "tractor_width",
    "tractor_length", "bombs", "rainbow", "jacks", "steal", "step",
    "step_extra", "turnover", "deadzone", "even_steps", "lowest", "no_small",
    "no_big",
]


def house_dict(house):
    d = {f: getattr(house, f) for f in HOUSE_FIELDS}
    d["lowest"] = list(d["lowest"])
    return d


def card_points(c):
    if c >= 52:
        return 0
    r = c % 13
    if r == 3:
        return 5
    return 10 if r in (8, 11) else 0


def make_play_table(house, players, decks, rank, suit, landlord, seed, calls=None):
    """Deal from the house's own deck and start at the first trick."""
    ff = calls is not None
    t0 = Table(players, decks, ff, rank, landlord, seed, house)
    deck = list(t0.deck)  # every card in play (the copies expansion)
    ksize = t0.kitty_size
    rng = random.Random(seed * 7919 + 13)
    rng.shuffle(deck)
    kitty = sorted(deck[:ksize])
    rest = deck[ksize:]
    assert len(rest) % players == 0, (len(rest), players, ksize)
    hand_size = len(rest) // players
    hands = [sorted(rest[hand_size * i: hand_size * (i + 1)]) for i in range(players)]
    return Table.from_hands(hands, kitty, rank=rank, suit=suit,
                            landlord=landlord, decks=decks, calls=calls, house=house)


def flat_state(t, house):
    """Everything roundFromFlatState needs to rebuild this RoundView."""
    deck = list(t.deck)
    copies = [deck.count(c) for c in range(54)]
    trick = [[int(s), [int(c) for c in cards]] for s, cards in t.trick]
    played = len(trick)
    history = [[int(s), [int(c) for c in cards]] for s, cards in t.history]
    # history includes the current trick as its tail; keep completed tricks only
    history = history[: len(history) - played]
    return {
        "phase": t.phase,
        "turn": t.turn,
        "players": t.players,
        "decks": t.decks,
        "rank": t.rank,
        "landlord": t.landlord if t.landlord is not None else -1,
        "finding_friends": t.finding_friends,
        "trump_suit": t.trump_suit,
        "top_bid": list(t.top_bid) if t.top_bid else None,
        "kitty_size": t.kitty_size,
        "teams": list(t.teams),
        "points": list(t.points),
        "hands": [[int(c) for c in t.hand(s)] for s in range(t.players)],
        "kitty": [int(c) for c in t.kitty()],
        "trick": trick,
        "trick_winner": t.trick_winner,
        "calls": [list(c) for c in t.calls],
        "history": history,
        "house": house_dict(house),
        "copies": copies,
        "burier": t.burier if t.burier is not None else -1,
        "ranks": list(t.ranks),
        "total": sum(card_points(c) for c in deck),
        "drawn": t.drawn,
        "loose": True,
    }


def dump_position(t, house, pid):
    entry = {"id": pid, "flat": flat_state(t, house), "tiers": {}}
    turn = t.turn
    for tier in TIERS:
        cands = candidates(t, tier)
        sf = state_features(t, turn, tier)
        pf = [play_features(t, c, tier) for c in cands[:MAX_PLAY_FEATURES]]
        entry["tiers"][str(tier)] = {
            "state_features_seat": turn,
            "state_features": [int(v) for v in sf],
            "candidates": [[int(c) for c in cand] for cand in cands],
            "play_features": [[int(v) for v in row] for row in pf],
        }
    return entry


def safe_lead(t, cands, rng):
    """Pick a candidate that is a single-unit lead (never a failing throw)."""
    if t.trick:
        return rng.choice(cands)
    single = []
    for c in cands:
        try:
            if len(t.readings(c)[0]) <= 1:
                single.append(c)
        except ValueError:
            continue
    return rng.choice(single) if single else rng.choice(cands)


def playout(house, players, decks, rank, suit, landlord, seed, calls, tag,
            max_positions, rng, out):
    """Deal and play out tricks, dumping lead and mid-trick positions."""
    try:
        t = make_play_table(house, players, decks, rank, suit, landlord, seed, calls)
    except ValueError as e:
        print(f"  skip {tag}: {e}")
        return
    if t.phase != "play":
        print(f"  skip {tag}: phase {t.phase}")
        return
    n = 0
    step = 0
    while t.phase == "play" and n < max_positions and step < 400:
        # Dump a lead position (fresh trick) or a mid-trick position.
        if not t.trick or len(t.trick) < t.players - 1:
            out.append(dump_position(t, house, f"{tag}-s{step}"))
            n += 1
        cands = candidates(t, 4)
        if not cands:
            break
        choice = safe_lead(t, cands, rng)
        before = len(choice)
        try:
            result = t.play(choice)
        except ValueError:
            break
        if len(result) != before:
            # A throw failed; the history now holds known[] state we cannot
            # record. Stop this playout rather than dump tainted positions.
            break
        step += 1


def main():
    rng = random.Random(20260426)
    out = []

    # (tag, house, players, decks, rank, suit, landlord, calls)
    configs = [
        ("default", PAGE, 4, 2, 0, None, 0, None),
        ("default-suit", PAGE, 4, 2, 5, 2, 2, None),
        ("default-ace", PAGE, 4, 2, 12, 0, 1, None),
        ("site", SITE, 4, 2, 0, None, 0, None),
        ("friends", PAGE, 4, 2, 5, None, 0, [[0, 0]]),
        ("protect-longer", HouseRules(protect="longer"), 4, 2, 0, 0, 0, None),
        ("protect-tractors", HouseRules(protect="tractors"), 4, 2, 0, 0, 0, None),
        ("protect-both", HouseRules(protect="both"), 4, 2, 0, 0, 0, None),
        ("protect-all", HouseRules(protect="all"), 4, 2, 0, 0, 0, None),
        ("throw-highest", HouseRules(throw_win="highest"), 4, 2, 0, 0, 0, None),
        ("throw-longest", HouseRules(throw_win="longest"), 4, 2, 0, 0, 0, None),
        ("tractor-wide", HouseRules(tractor_width=3), 4, 3, 0, 0, 0, None),
        ("tractor-long", HouseRules(tractor_length=3), 4, 2, 0, 0, 0, None),
        ("tractor-single", HouseRules(tractor_width=1, tractor_length=1), 4, 2, 0, 0, 0, None),
        ("bombs-any", HouseRules(bombs="any"), 4, 4, 0, 0, 0, None),
        ("bombs-follow", HouseRules(bombs="follow"), 4, 4, 0, 0, 0, None),
        ("rainbow4", HouseRules(rainbow=4), 4, 2, 0, None, 0, None),
        ("rainbow5", HouseRules(rainbow=5), 4, 2, 5, 1, 0, None),
        ("jacks", HouseRules(jacks=True), 4, 2, 9, 0, 0, None),
        ("steal", HouseRules(steal=True), 4, 2, 0, 0, 0, None),
        ("scoring", HouseRules(step=25, step_extra=5, turnover=3, deadzone=2,
                               even_steps=True), 4, 2, 0, 0, 0, None),
        ("special-decks", HouseRules(lowest=(1, 2), no_small=1, no_big=1),
         4, 3, 5, 0, 0, None),
        ("six-decks", PAGE, 6, 6, 0, 0, 0, None),
        ("many-players", PAGE, 6, 3, 0, 0, 0, None),
        ("ten-players", PAGE, 10, 4, 0, 0, 0, None),
        ("big-table", HouseRules(kitty=12, protect="both", bombs="any",
                                 rainbow=4, steal=True, jacks=True),
         6, 4, 9, 2, 0, None),
        ("big-friends", HouseRules(friends=2, protect="all", rainbow=5),
         6, 3, 5, 1, 0, [[1, 0], [2, 0]]),
    ]

    for tag, house, players, decks, rank, suit, landlord, calls in configs:
        before = len(out)
        # zlib.crc32, not hash(): Python randomizes string hashes per process.
        playout(house, players, decks, rank, suit, landlord,
                seed=zlib.crc32(tag.encode()) % 100000, calls=calls, tag=tag,
                max_positions=6, rng=rng, out=out)
        print(f"  {tag}: {len(out) - before} positions")

    doc = {
        "meta": {
            "generator": "gen_engine5_gt.py",
            "dims": dict(DIMS),
            "tiers": TIERS,
            "max_play_features": MAX_PLAY_FEATURES,
            "note": ("play-phase positions across house rules; flat state rebuilds "
                     "the RoundView; candidates and state/play features per tier"),
        },
        "positions": out,
    }
    with open(OUT, "w") as f:
        json.dump(doc, f)
    n_cand = sum(len(p["tiers"]["1"]["candidates"]) for p in out)
    print(f"wrote {OUT} {os.path.getsize(OUT)} bytes, {len(out)} positions, "
          f"{n_cand} tier-1 candidates")


if __name__ == "__main__":
    main()
