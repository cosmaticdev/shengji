#!/usr/bin/env python3
"""Ground truth for the JS worlds port (agent.pyx's _bury_odds, _guess_holders,
_deal_world and Player.sample_deal), format 5 (NEW engine).

Run with the NEW engine's fresh build (the venv-sjb5 Scripts/python.exe and its
site-packages .pyd files are STALE; the build/ tree is current):

  PYTHONPATH="C:/Users/cael/AppData/Local/Temp/Shengji-Bot-new/build/lib.win-amd64-cpython-313;C:/Users/cael/AppData/Local/Temp/venv-sjb5/Lib/site-packages" \
  "C:/Users/cael/AppData/Local/Microsoft/WindowsApps/PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0/python.exe" gen_worlds5_gt.py

Writes format5_worlds.json next to this script. Seeded and deterministic, so
re-running reproduces the file byte for byte.

Positions are play-phase tables built with Table.from_hands (default house plus
throw_penalty, bombs, rainbow and jacks variants; 4 players, 1-2 decks), some
driven a few legal single-unit leads into mid-trick positions so the seat to
act is not the burier and the kitty is dealt again; a few Table.from_view
positions add turned-up kitty cards and a shown bid (known cards). Failed
throws are deliberately avoided, so known[] stays zero except on the
from_view bid positions, where it is mirrored here: game.pyx's from_view
clamps known[] while dealing the made-up hands, and that clamp is reproduced
in from_view_known below. The tier-5 state bytes dumped per position let the
JS test verify the whole flat-state round trip (including known[] and
turned[]) byte for byte, since encode_state's tier-5 block reads R.known.

For every position, for each seed in SEEDS and for BOTH models (level5: no
belief net, odds null; level6: belief odds), a fresh
Player(model.agent(eps=0.0, search=True), seed=S) calls sample_deal(table)
and the resulting (hands, kitty) is dumped together with the flat state from
before dealing (shared per position; sample_deal does not mutate the table).
sample_deal makes up to 9 deal attempts with strict = t < 8 and returns its
last partial W when all fail; on these consistent positions the final,
non-strict attempt always succeeds, and check_deal asserts per sample that
every unseen card is dealt exactly once (so no fixture relies on a partial
world).

The belief odds are dumped rather than recomputed in JS because the reference
build's net inference (FMA vectors over half-precision weights) is not
bit-identical to net.ts's sequential accumulation; the dumped odds are the
engine's float32 values as exact doubles, so the JS deal replay is byte
exact. They are recomputed here with the engine's own Net.__call__ (the same
C path _guess_holders uses) plus a float32-exact Python port of
_guess_holders' arithmetic (math.exp is the same UCRT exp the engine calls,
and numpy float32 scalars round like C float stores).
"""
import json
import math
import os
import random
import zlib

import numpy as np

from shengji_bot.engine.agent import Player
from shengji_bot.engine.features import state_features
from shengji_bot.engine.game import Table
from shengji_bot.engine.moves import candidates
from shengji_bot.engine.net import Net
from shengji_bot.house import HouseRules, PAGE
from shengji_bot.model import Model

import gen_engine5_gt as G  # house_dict, card_points, make_play_table, flat_state, safe_lead

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format5_worlds.json")
MODELS = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "static", "models"
)

SEEDS = [11, 222, 3333]
NCARD = 54
HOLDERS = 6
MEMORY = 5


def make_view_slots(t):
    """Port of features.pyx's _make_view for the seat to act (V.slot only)."""
    hand = [0] * NCARD
    for c in t.hand(t.turn):
        hand[c] += 1
    rank = t.rank
    suit = t.trump_suit
    tsuit = -1 if suit is None else suit
    length = [0] * 4
    order = [0, 1, 2, 3]
    for s in range(4):
        l = 0
        for r in range(13):
            if r != rank:
                l += hand[s * 13 + r]
        if s == tsuit:
            l = 1000
        length[s] = l
    for i in range(1, 4):
        j = i
        while j > 0 and length[order[j - 1]] < length[order[j]]:
            order[j - 1], order[j] = order[j], order[j - 1]
            j -= 1
    col = [0] * 4
    for i in range(4):
        col[order[i]] = i
    slot = [0] * NCARD
    for c in range(52):
        s = col[c // 13]
        slot[c] = 52 + s if c % 13 == rank else s * 13 + c % 13
    slot[52] = 56
    slot[53] = 57
    return slot


def compute_odds(t, model):
    """The engine's _guess_holders odds for this table, as a float32 array
    shaped (n + 1, NCARD) — seat n is the kitty.

    Mirrors Player.sample_deal: encode_state at R.turn with the model's tier,
    the belief net's forward pass through the engine's own Net (bit-identical
    to what _guess_holders reads), then _guess_holders' arithmetic with C
    float semantics: exp() stored to a float, hn[s] * odds[s][c] an int *
    float multiply done in float32 before widening into the double total, and
    the final /= total rounding the double quotient back to float32.
    """
    me = t.turn
    n = t.players
    state = state_features(t, me, model.tier)
    belief = Net(model.belief)  # same construction as Model.agent
    logits = belief(np.ascontiguousarray(state).reshape(1, -1))[0]
    slot = make_view_slots(t)
    hn = [len(t.hand(s)) for s in range(n)]
    ksize = t.kitty_size
    burier = t.burier
    odds = np.ones((n + 1, NCARD), dtype=np.float32)
    for c in range(NCARD):
        odds[:, c] = 1.0
        z = logits[slot[c] * HOLDERS : slot[c] * HOLDERS + HOLDERS]
        for k in range(HOLDERS):
            if k == MEMORY:
                s = n
            elif k + 1 < n:
                s = (me + k + 1) % n
            else:
                continue
            v = float(z[k])
            v = 8.0 if v > 8.0 else -8.0 if v < -8.0 else v
            odds[s, c] = np.float32(math.exp(v))
        total = 0.0
        for s in range(n):
            if s != me:
                total += float(np.float32(np.float32(hn[s]) * odds[s, c]))
        if me != burier:
            total += float(np.float32(np.float32(ksize) * odds[n, c]))
        for s in range(n + 1):
            odds[s, c] = np.float32(np.float64(odds[s, c]) / total)
    return odds


def from_view_known(players, copies, viewer, viewer_hand, own_kitty, bids):
    """Reproduces Table.from_view's R.known (game.pyx): bids mark cards known,
    then the clamp while the made-up hands are dealt — the viewer's known is
    capped by what their hand holds, everyone else's by the cards left, in
    seat order."""
    known = [[0] * NCARD for _ in range(players)]
    for s, c, k in bids:
        known[s][c] = max(known[s][c], k)
    left = list(copies)
    for c in list(viewer_hand) + list(own_kitty):
        left[c] -= 1
    for s in range(players):
        if s == viewer:
            for c in range(NCARD):
                known[s][c] = min(known[s][c], viewer_hand.count(c))
            continue
        for c in range(NCARD):
            known[s][c] = min(known[s][c], left[c])
            left[c] -= known[s][c]
    return known


def flat_state_ext(t, house, known=None):
    """gen_engine5_gt's flat state plus turned[] and known[] (both default
    empty; known is mirrored for the from_view bid positions)."""
    d = G.flat_state(t, house)
    d["turned"] = [int(c) for c in t.turned_up]
    if known is None:
        known = [[0] * NCARD for _ in range(t.players)]
    d["known"] = [
        [[c, known[s][c]] for c in range(NCARD) if known[s][c] > 0]
        for s in range(t.players)
    ]
    return d


def check_deal(t, hands, kitty):
    """Asserts sample_deal returned a complete, consistent world (so the
    engine never handed back a partial W from 9 failed attempts here)."""
    n = t.players
    me = t.turn
    for s in range(n):
        assert len(hands[s]) == len(t.hand(s)), (s, len(hands[s]), len(t.hand(s)))
    assert sorted(hands[me]) == sorted(int(c) for c in t.hand(me))
    if me != t.burier:
        assert len(kitty) == t.kitty_size, (len(kitty), t.kitty_size)
    else:
        assert sorted(kitty) == sorted(int(c) for c in t.kitty())
    seen = [0] * NCARD
    for _, cards in t.history:
        for c in cards:
            seen[c] += 1
    copies = [0] * NCARD
    for c in t.deck:
        copies[c] += 1
    for c in range(NCARD):
        total = seen[c] + kitty.count(c)
        for s in range(n):
            total += hands[s].count(c)
        assert total == copies[c], (c, total, copies[c])


def dump_position(t, house, pid, known=None):
    me = t.turn
    return {
        "id": pid,
        "flat": flat_state_ext(t, house, known),
        "slot": make_view_slots(t),
        "state5": [int(v) for v in state_features(t, me, 5)],
        "samples": [],
    }


def add_samples(entry, t, models):
    for model_name, model in models:
        for seed in SEEDS:
            agent = model.agent(eps=0.0, search=True)
            player = Player(agent, seed=seed)
            hands, kitty = player.sample_deal(t)
            check_deal(t, hands, kitty)
            sample = {
                "model": model_name,
                "seed": seed,
                "odds": None,
                "hands": [[int(c) for c in h] for h in hands],
                "kitty": [int(c) for c in kitty],
            }
            if agent.belief_net is not None:
                odds = compute_odds(t, model)
                sample["odds"] = [float(v) for v in odds.ravel()]
            entry["samples"].append(sample)


def playout(house, players, decks, rank, suit, landlord, seed, tag, max_positions,
            rng, out, models):
    """Deal from the house's deck and play safe single-unit leads, dumping
    lead and mid-trick positions (gen_engine5_gt's playout, trimmed)."""
    try:
        t = G.make_play_table(house, players, decks, rank, suit, landlord, seed)
    except ValueError as e:
        print(f"  skip {tag}: {e}")
        return
    if t.phase != "play":
        print(f"  skip {tag}: phase {t.phase}")
        return
    n = 0
    step = 0
    while t.phase == "play" and n < max_positions and step < 12:
        if not t.trick or len(t.trick) < t.players - 1:
            entry = dump_position(t, house, f"{tag}-s{step}")
            add_samples(entry, t, models)
            out.append(entry)
            n += 1
        cands = candidates(t, 4)
        if not cands:
            break
        choice = G.safe_lead(t, cands, rng)
        before = len(choice)
        try:
            result = t.play(choice)
        except ValueError:
            break
        if len(result) != before:
            # A throw failed; known[] would be marked. Stop this playout.
            break
        step += 1


def view_positions(base_house, models, out):
    """from_view positions with turned-up kitty cards and a shown bid, derived
    from a from_hands deal so the viewer's hand and the kitty are real."""
    base = G.make_play_table(base_house, 4, 2, 0, None, 0, seed=4242)
    viewer_hand = [int(c) for c in base.hand(0)]
    kitty = [int(c) for c in base.kitty()]
    copies = [0] * NCARD
    for c in base.deck:
        copies[c] += 1
    # Turned-up cards: three distinct kitty cards everyone saw.
    turned = sorted(set(kitty))[:3]
    # A shown bid: a pair of a trump card the viewer does not hold and that is
    # not in the kitty, bid by seat 2.
    rank = base.rank
    tsuit = base.trump_suit
    bid_card = None
    for c in range(NCARD):
        is_trump = c >= 52 or c % 13 == rank or (tsuit is not None and c // 13 == tsuit)
        if is_trump and copies[c] >= 2 and c not in viewer_hand and c not in kitty:
            bid_card = c
            break
    assert bid_card is not None
    bids = [(2, bid_card, 2)]

    for tag, landlord, burier, with_bids in [
        ("view-turned", 1, 0, False),
        ("view-known", 1, 0, True),
        ("view-known-burier", 0, 0, True),
    ]:
        use_bids = bids if with_bids else []
        t = Table.from_view(
            0,
            viewer_hand,
            phase="play",
            players=4,
            decks=2,
            rank=rank,
            landlord=landlord,
            suit=tsuit,
            bids=use_bids,
            burier=burier,
            turned=turned,
            kitty=kitty,
            house=base_house,
        )
        assert t.phase == "play", (tag, t.phase)
        vcopies = [0] * NCARD
        for c in t.deck:
            vcopies[c] += 1
        known = from_view_known(4, vcopies, 0, viewer_hand, kitty, use_bids)
        entry = dump_position(t, base_house, tag, known)
        add_samples(entry, t, models)
        out.append(entry)


def main():
    from shengji_bot.engine.agent import Player as _Player

    assert hasattr(_Player, "sample_deal"), "stale engine build (no sample_deal)"
    models = [
        ("level5", Model.load(os.path.join(MODELS, "level5.npz"))),
        ("level6", Model.load(os.path.join(MODELS, "level6.npz"))),
    ]
    for name, m in models:
        print(f"  {name}: tier {m.tier} worlds {m.worlds} belief {bool(m.belief)}")

    rng = random.Random(20260507)
    out = []

    # (tag, house, players, decks, rank, suit, landlord)
    configs = [
        ("default", PAGE, 4, 2, 0, None, 0),
        ("default-1deck", PAGE, 4, 1, 0, None, 0),
        ("default-suit", PAGE, 4, 2, 5, 2, 2),
        ("throw-penalty", HouseRules(throw_penalty=True), 4, 2, 0, 0, 0),
        ("bombs-any", HouseRules(bombs="any"), 4, 2, 0, 0, 0),
        ("rainbow4", HouseRules(rainbow=4), 4, 2, 0, None, 0),
        ("jacks", HouseRules(jacks=True), 4, 2, 9, 0, 0),
    ]
    for tag, house, players, decks, rank, suit, landlord in configs:
        before = len(out)
        playout(house, players, decks, rank, suit, landlord,
                seed=zlib.crc32(tag.encode()) % 100000, tag=tag, max_positions=5,
                rng=rng, out=out, models=models)
        print(f"  {tag}: {len(out) - before} positions")

    before = len(out)
    view_positions(PAGE, models, out)
    print(f"  view: {len(out) - before} positions")

    doc = {
        "meta": {
            "generator": "gen_worlds5_gt.py",
            "seeds": SEEDS,
            "models": [name for name, _ in models],
            "note": (
                "play-phase positions; per position the flat state before "
                "dealing, V.slot and the tier-5 state bytes at R.turn, and per "
                "model x seed the sample_deal result (hands, kitty) with the "
                "engine's belief odds (level6) or null (level5)"
            ),
        },
        "positions": out,
    }
    with open(OUT, "w") as f:
        json.dump(doc, f)
    n_samples = sum(len(p["samples"]) for p in out)
    print(f"wrote {OUT} {os.path.getsize(OUT)} bytes, {len(out)} positions, "
          f"{n_samples} samples")


if __name__ == "__main__":
    main()
