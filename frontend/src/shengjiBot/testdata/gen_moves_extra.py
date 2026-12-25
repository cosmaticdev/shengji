"""Scratch generator (not part of the repo): extra ground truth for moves.ts
paths the shipped fixtures do not cover — the follow ladder (binding_req/_meet),
cheapest overruff, discard fills, trump meets, and tier-dependent lead knowledge
(unseen_cards/others_void with populated trackers).

Part 1: random playouts from the shipped positions, dumping lead and mid-trick
situations with candidates for every tier.
Part 2: crafted from_hands scenarios that deterministically hit each path.
"""
import json
import os
import random
import sys

sys.path.insert(0, r"C:\Users\cael\AppData\Local\Temp\Shengji-Bot")

from shengji_bot.engine.game import Table
from shengji_bot.engine.moves import candidates

SRC = r"C:\Users\cael\AppData\Local\Temp\Shengji-Bot\gt\ground_truth.json"
OUT_DIR = r"C:\Users\cael\AppData\Local\Temp\moves_extra"
OUT = os.path.join(OUT_DIR, "extra_gt.json")

gt = json.load(open(SRC))
positions = gt["play_positions"] + gt["midgame_positions"]


def dump(t, tag):
    entry = {
        "tag": tag,
        "flat": {
            "phase": t.phase,
            "turn": t.turn,
            "players": t.players,
            "decks": t.decks,
            "rank": t.rank,
            "landlord": t.landlord,
            "finding_friends": t.finding_friends,
            "trump_suit": t.trump_suit,
            "top_bid": t.top_bid,
            "kitty_size": t.kitty_size,
            "teams": t.teams,
            "points": t.points,
            "hands": [[int(c) for c in t.hand(s)] for s in range(t.players)],
            "kitty": [int(c) for c in t.kitty()],
            "trick": [[int(s), [int(c) for c in cards]] for s, cards in t.trick],
            "trick_winner": t.trick_winner,
            "calls": t.calls,
            "history": [[int(s), [int(c) for c in cards]] for s, cards in t.history],
        },
        "tiers": {},
    }
    for tier in (1, 2, 3, 4, 5):
        cands = candidates(t, tier)
        entry["tiers"][str(tier)] = {
            "candidates": [[int(c) for c in cand] for cand in cands]
        }
    return entry


out = []
rng = random.Random(20241225)

# ---- part 1: random playouts from the shipped positions -------------------
MAX_RANDOM = 700
for trial in range(14):
    for pos in positions:
        if len(out) >= MAX_RANDOM:
            break
        c = pos["construction"]
        t = Table.from_hands(
            c["hands"], c["kitty"], rank=c["rank"], suit=c["suit"],
            landlord=c["landlord"], decks=c["decks"], calls=c.get("calls"),
        )
        for seat, cards in pos.get("history", []):
            t.play(cards)
        for step in range(80):
            if t.phase != "play":
                break
            cands = candidates(t, 4)
            if not cands:
                break
            if rng.random() < 0.30:
                kind = "randfollow" if t.trick else "randlead"
                out.append(dump(t, "%s-%s-t%d-s%d" % (kind, pos["id"], trial, step)))
                if len(out) >= MAX_RANDOM:
                    break
            if t.trick:
                choice = rng.choice(cands)
            else:
                multi = [x for x in cands if len(x) > 1]
                choice = rng.choice(multi) if multi and rng.random() < 0.75 else rng.choice(cands)
            try:
                t.play(choice)
            except ValueError:
                break
    if len(out) >= MAX_RANDOM:
        break

# ---- part 2: crafted scenarios --------------------------------------------
# rank=0 (twos trump), suit=None (no-trump): trump = cards 0,13,26,39,52,53.
# Plain spades = cards 1..12, hearts 14..25, diamonds 27..38, clubs 40..51.
RANK, SUIT, DECKS, LANDLORD = 0, None, 2, 0


def crafted(tag, hands, kitty, plays):
    t = Table.from_hands(hands, kitty, rank=RANK, suit=SUIT,
                         landlord=LANDLORD, decks=DECKS)
    for cards in plays:
        t.play(cards)
    out.append(dump(t, tag))


# A: ladder — pair led, follower holds 3 of the suit (have > need > 1).
crafted("craft-A-ladder",
        [[1, 1, 14, 15, 16, 17, 18, 19],
         [2, 3, 4, 20, 21, 22, 23, 24],
         [25, 27, 28, 29, 30, 31, 32, 33],
         [34, 35, 36, 37, 38, 40, 41, 42]],
        [43, 44, 45, 46, 47, 48, 49, 50],
        [[1, 1]])

# B: discard fill — 4-card throw led, follower holds exactly 1 of the suit.
crafted("craft-B-discardfill",
        [[1, 1, 3, 3, 14, 15, 16, 17],
         [2, 0, 18, 19, 20, 21, 22, 23],
         [24, 25, 27, 28, 29, 30, 31, 32],
         [33, 34, 35, 36, 37, 38, 40, 41]],
        [42, 43, 44, 45, 46, 47, 48, 49],
        [[1, 1, 3, 3]])

# C: void discard on a single lead (have == 0, need == 1).
crafted("craft-C-voidsingle",
        [[1, 14, 15, 16, 17, 18, 19, 20],
         [21, 22, 23, 24, 25, 27, 28, 29],
         [30, 31, 32, 33, 34, 35, 36, 37],
         [38, 40, 41, 42, 43, 44, 45, 46]],
        [47, 48, 49, 50, 51, 5, 6, 7],
        [[1]])

# D: trump meet without overruff — pair led, follower void with trumps, no ruff yet.
crafted("craft-D-trumpmeet",
        [[1, 1, 14, 15, 16, 17, 18, 19],
         [0, 0, 13, 20, 21, 22, 23, 24],
         [25, 27, 28, 29, 30, 31, 32, 33],
         [34, 35, 36, 37, 38, 40, 41, 42]],
        [43, 44, 45, 46, 47, 48, 49, 50],
        [[1, 1]])

# E1: overruff that succeeds — 2-unit throw led, seat 1 ruffs with trumps and
# wins, seat 2 is void with the jokers (can overruff).
crafted("craft-E1-overruff",
        [[1, 1, 3, 3, 14, 15, 16, 17],
         [0, 0, 13, 13, 27, 28, 29, 30],
         [52, 52, 53, 53, 18, 19, 20, 21],
         [22, 23, 24, 25, 31, 32, 33, 34]],
        [35, 36, 37, 38, 40, 41, 42, 43],
        [[1, 1, 3, 3], [0, 0, 13, 13]])

# E2: overruff that finds nothing — same trick, seat 2 holds only low twos.
crafted("craft-E2-overruffnone",
        [[1, 1, 3, 3, 14, 15, 16, 17],
         [0, 0, 13, 13, 27, 28, 29, 30],
         [26, 26, 39, 39, 18, 19, 20, 21],
         [22, 23, 24, 25, 31, 32, 33, 34]],
        [35, 36, 37, 38, 40, 41, 42, 43],
        [[1, 1, 3, 3], [0, 0, 13, 13]])

# F: exact follow — pair led, follower holds exactly 2 of the suit.
crafted("craft-F-exact",
        [[1, 1, 14, 15, 16, 17, 18, 19],
         [2, 3, 20, 21, 22, 23, 24, 25],
         [27, 28, 29, 30, 31, 32, 33, 34],
         [35, 36, 37, 38, 40, 41, 42, 43]],
        [44, 45, 46, 47, 48, 49, 50, 51],
        [[1, 1]])

# G: trump lead — pair of twos led, follower holds three single trumps.
crafted("craft-G-trumplead",
        [[0, 0, 14, 15, 16, 17, 18, 19],
         [13, 26, 39, 20, 21, 22, 23, 24],
         [25, 27, 28, 29, 30, 31, 32, 33],
         [34, 35, 36, 37, 38, 40, 41, 42]],
        [43, 44, 45, 46, 47, 48, 49, 50],
        [[0, 0]])

# H: tractor led, follower holds three adjacent pairs (chains in _meet).
crafted("craft-H-tractor",
        [[1, 1, 2, 2, 14, 15, 16, 17],
         [3, 3, 4, 4, 5, 5, 20, 21],
         [22, 23, 24, 25, 27, 28, 29, 30],
         [31, 32, 33, 34, 35, 36, 37, 38]],
        [40, 41, 42, 43, 44, 45, 46, 47],
        [[1, 1, 2, 2]])

os.makedirs(OUT_DIR, exist_ok=True)
with open(OUT, "w") as f:
    json.dump(out, f)
print("wrote", OUT, os.path.getsize(OUT), "bytes,", len(out), "situations")
from collections import Counter
print(Counter(e["tag"].split("-")[0] for e in out))
