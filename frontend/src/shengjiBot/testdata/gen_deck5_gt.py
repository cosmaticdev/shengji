#!/usr/bin/env python3
"""Ground truth for round.ts's computeDeck (a port of game.pyx's _make_deck).

Run with the NEW engine installed (venv-sjb5):
  C:/Users/cael/AppData/Local/Temp/venv-sjb5/Scripts/python.exe gen_deck5_gt.py

Writes format5_deck.json next to this script. Each case builds a Table straight
from the house (which runs _make_deck) and records the deck it ended up with:
the per-card copy counts, the number of cards, their point total and the kitty
size, plus the inputs computeDeck needs (house, decks, players, ranks,
landlord). Cases the engine rejects are recorded as such, so the port can be
checked on the rejection path too.

Windows paths only: Git Bash /tmp paths do not resolve in Windows Python.
"""
import json
import os

from shengji_bot.engine.game import Table
from shengji_bot.house import HouseRules, PAGE, SITE

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format5_deck.json")

# The rejections read_house raises before _make_deck is ever reached.
READ_HOUSE_MESSAGES = (
    "house rules have",
    "supported:",
    "an odd number of players",
    "name 1 to",
    "these rules change more than",
)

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


def case(tag, house, players, decks, rank, landlord, ranks=None, ff=False):
    """One table; landlord None opens the bidding (the engine's open_seat)."""
    entry = {
        "id": tag,
        "house": house_dict(house),
        "players": players,
        "decks": decks,
        "ranks": list(ranks) if ranks is not None else [rank] * players,
        "landlord": -1 if landlord is None else landlord,
        "finding_friends": ff,
    }
    try:
        t = Table(players, decks, ff, rank, landlord, 0, house, ranks)
    except ValueError as e:
        entry["error"] = str(e)
        # read_house's own checks run before _make_deck; computeDeck ports only
        # the latter, so the test needs to know which one fired.
        entry["stage"] = (
            "read_house" if str(e).startswith(READ_HOUSE_MESSAGES) else "make_deck"
        )
        return entry
    deck = list(t.deck)
    entry["copies"] = [deck.count(c) for c in range(54)]
    entry["ncards"] = len(deck)
    entry["total"] = sum(card_points(c) for c in deck)
    entry["ksize"] = t.kitty_size
    return entry


def main():
    out = []
    # Plain tables at several sizes, with and without a landlord.
    for players, decks in [(4, 1), (4, 2), (4, 4), (5, 2), (6, 3), (6, 6),
                           (8, 4), (10, 4), (16, 8)]:
        ff = players % 2 == 1
        out.append(case(f"page-{players}p{decks}d", PAGE, players, decks, 0, 0, ff=ff))
        out.append(case(f"page-{players}p{decks}d-open", PAGE, players, decks, 0,
                        None, ff=ff))
    # Kitty sizes: the usual one, explicit ones that deal evenly, and ones that
    # need low cards taking out.
    for kitty in [None, 0, 1, 6, 8, 12, 20, 25]:
        out.append(case(f"kitty-{kitty}", HouseRules(kitty=kitty), 4, 2, 0, 0))
        out.append(case(f"kitty-{kitty}-open", HouseRules(kitty=kitty), 4, 2, 0,
                        None))
        out.append(case(f"kitty-{kitty}-6p", HouseRules(kitty=kitty), 6, 3, 0, 0))
    # Special decks: lowest ranks removed, jokers missing.
    out.append(case("low-5", HouseRules(lowest=(5,)), 4, 2, 5, 0))
    out.append(case("low-5-5", HouseRules(lowest=(5, 5)), 4, 2, 5, 0))
    out.append(case("low-5-9", HouseRules(lowest=(5, 9)), 4, 2, 5, 0))
    out.append(case("low-5-3decks", HouseRules(lowest=(5, 5, 5)), 4, 3, 5, 0))
    out.append(case("low-5-open", HouseRules(lowest=(5, 5)), 4, 2, 5, None))
    out.append(case("no-jokers", HouseRules(no_small=1, no_big=2), 4, 3, 0, 0))
    out.append(case("no-jokers-2d", HouseRules(no_small=2, no_big=2), 4, 2, 0, 0))
    out.append(case("low-and-no-jokers", HouseRules(lowest=(1, 2), no_small=1,
                                                    no_big=1), 4, 3, 5, 0))
    out.append(case("site-low", HouseRules(lowest=(3, 3), bonus=True,
                                           uncapped=True), 4, 2, 5, 0))
    # Open seat with different ranks per player.
    out.append(case("open-ranks", PAGE, 4, 2, 0, None, ranks=[0, 5, 9, 12]))
    out.append(case("open-ranks-low", HouseRules(lowest=(5, 5)), 4, 2, 0, None,
                    ranks=[0, 5, 9, 12]))
    out.append(case("open-ranks-6p", PAGE, 6, 3, 0, None,
                    ranks=[0, 3, 5, 8, 11, 12]))
    # Scoring rules that change the step.
    out.append(case("step-25", HouseRules(step=25), 4, 2, 0, 0))
    out.append(case("step-extra", HouseRules(step_extra=5), 4, 2, 0, 0))
    out.append(case("turnover-3", HouseRules(turnover=3), 4, 2, 0, 0))
    out.append(case("deadzone-2", HouseRules(deadzone=2), 4, 2, 0, 0))
    out.append(case("even-steps", HouseRules(even_steps=True, step=5), 4, 2, 0, 0))
    out.append(case("site", SITE, 4, 2, 0, 0))
    out.append(case("site-6p", SITE, 6, 3, 0, 0, ff=True))
    # Houses the engine rejects.
    out.append(case("bad-step", HouseRules(step=7), 4, 2, 0, 0))
    out.append(case("bad-kitty", HouseRules(kitty=200), 4, 2, 0, 0))
    out.append(case("bad-rank", HouseRules(lowest=(5, 5)), 4, 2, 0, 0))
    out.append(case("bad-too-many-decks", HouseRules(lowest=(5, 5, 5, 5)), 4, 2, 5, 0))

    doc = {
        "meta": {
            "generator": "gen_deck5_gt.py",
            "note": ("_make_deck ground truth: copies, ncards, total and ksize "
                     "per house and table; error holds the engine's rejection"),
        },
        "cases": out,
    }
    with open(OUT, "w") as f:
        json.dump(doc, f)
    ok = sum(1 for c in out if "error" not in c)
    print(f"wrote {OUT} {os.path.getsize(OUT)} bytes, {len(out)} cases "
          f"({ok} valid, {len(out) - ok} rejected)")


if __name__ == "__main__":
    main()
