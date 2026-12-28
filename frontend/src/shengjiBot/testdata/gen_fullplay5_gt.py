#!/usr/bin/env python3
"""Ground truth for the JS fullplay port (fullplay.ts), format 5 (NEW engine).

Run with the NEW engine built and on PYTHONPATH (the venv invocation in
gen_engine5_gt.py's docstring is stale):

  PYTHONPATH="C:/Users/cael/AppData/Local/Temp/Shengji-Bot-new/build/lib.win-amd64-cpython-313;C:/Users/cael/AppData/Local/Temp/venv-sjb5/Lib/site-packages" "C:/Users/cael/AppData/Local/Microsoft/WindowsApps/PythonSoftwareFoundation.Python.3.13_qbz5n2kfra8p0/python.exe" gen_fullplay5_gt.py

Writes format5_fullplay.json next to this script. Drives engine Table
positions through play sequences and dumps, per step: the flat state before
(the extended FlatState roundFromFlatState rebuilds, including turned,
thrown, tricks, jack, early, att, delta, defended, fallen, bonus and known as
[card, count] pairs per seat), the cards offered, the cards that actually
counted (Table.play's return), and the flat state after.

Fields the Table API does not expose are mirrored deterministically alongside
the engine: thrown (reset on each lead; offered minus counted on a failed
throw), tricks (completed-trick counter), jack (from the last completed
trick's winning play), known (a failed throw marks every offered card known
to the leader, max with its count; playing a known card decrements it), and
-- once the round is done, where the API reports turn None and trick [] --
turn (the last seat to play, which _put_down leaves R.turn at) and trick (the
completed last trick, which _end_trick leaves on the table). turned stays
empty: every position is built with from_hands.

Scenarios: (a) targeted failed throws -- a pair-plus-single lead that a later
seat can beat, with throw_penalty off and on, a rainbow-lead failure, and a
finding-friends pair contrasting single_join off and on; (b) seeded random
playouts across house variants (default, throw_penalty, bombs, rainbow,
jacks, single_join, finding_friends, power, bonus, uncapped, even_steps)
driven by the engine's own candidate list until the round ends, so _finish's
fields are exercised. Multi-card candidates are preferred with probability
0.3 so failed throws occur in the playouts too. Seeded, so re-running
reproduces the file byte for byte.
"""

import json
import os
import random
import zlib

from shengji_bot.engine.game import Table
from shengji_bot.engine.moves import candidates
from shengji_bot.house import HouseRules, PAGE

from gen_engine5_gt import house_dict, card_points

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format5_fullplay.json")

NCARD = 54
SMALL_JOKER = 52
THROW_BIAS = 0.3  # probability of preferring a multi-card candidate


class Mirror:
    """Round fields the Table API does not expose, tracked alongside it."""

    def __init__(self, players, turn):
        self.players = players
        self.turn = turn
        self.thrown = 0
        self.tricks = 0
        self.jack = 0
        self.known = [[0] * NCARD for _ in range(players)]
        self.trick = []  # [[seat, counted cards]], leader first

    @property
    def played(self):
        return len(self.trick)

    def record(self, t, seat, offered, counted):
        """Update the mirror after t.play(offered) returned counted."""
        was_lead = self.played == 0
        failed = was_lead and len(counted) < len(offered)
        if was_lead:
            self.thrown = 0
            if failed:
                # _fail_throw: the leader showed every offered card.
                shown = [0] * NCARD
                for c in offered:
                    shown[c] += 1
                for j in range(NCARD):
                    if shown[j] > self.known[seat][j]:
                        self.known[seat][j] = shown[j]
                self.thrown = len(offered) - len(counted)
        # _put_down's per-card loop decrements known for cards played.
        for c in counted:
            if self.known[seat][c] > 0:
                self.known[seat][c] -= 1
        self.trick.append([seat, list(counted)])
        if self.played == self.players:
            self.tricks += 1
            winner = t.trick_winner
            win_play = next(cards for s, cards in self.trick if s == winner)
            self.jack = (
                1 + winner
                if len(win_play) == 1
                and win_play[0] < SMALL_JOKER
                and win_play[0] % 13 == 9
                else 0
            )
            if t.phase == "done":
                # _end_trick returns after _finish without touching turn or
                # the table: turn stays at the last seat to play, and the
                # completed trick stays on it.
                self.turn = seat
            else:
                self.trick = []
                self.turn = t.turn
        else:
            self.turn = t.turn


def dump_flat(t, mirror, house):
    """The extended flat state roundFromFlatState rebuilds, plus mirror fields."""
    deck = list(t.deck)
    copies = [deck.count(c) for c in range(NCARD)]
    trick = [[int(s), [int(c) for c in cards]] for s, cards in mirror.trick]
    played = len(trick)
    history = [[int(s), [int(c) for c in cards]] for s, cards in t.history]
    # history includes the current trick as its tail; keep completed tricks only
    history = history[: len(history) - played]
    flat = {
        "phase": t.phase,
        "turn": mirror.turn,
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
        "fines": list(t.fines),
        "turned": [int(c) for c in t.turned_up],
        "thrown": mirror.thrown,
        "tricks": mirror.tricks,
        "jack": mirror.jack,
        "early": False,
        "hands": [[int(c) for c in t.hand(s)] for s in range(t.players)],
        "kitty": [int(c) for c in t.kitty()],
        "trick": trick,
        "trick_winner": t.trick_winner,
        "calls": [list(c) for c in t.calls],
        "history": history,
        "known": [
            [[c, mirror.known[s][c]] for c in range(NCARD) if mirror.known[s][c]]
            for s in range(t.players)
        ],
        "house": house_dict(house),
        "copies": copies,
        "burier": t.burier if t.burier is not None else -1,
        "ranks": list(t.ranks),
        "total": sum(card_points(c) for c in deck),
        "drawn": t.drawn,
        "loose": True,
    }
    if t.phase == "done":
        res = t.result
        flat["early"] = bool(res["early"])
        flat["att"] = res["attack_points"]
        flat["delta"] = res["levels"]
        flat["defended"] = bool(res["defended"])
        flat["fallen"] = bool(res["back_to_two"])
        flat["bonus"] = res["kitty_bonus"]
    return flat


def build_table(house, players, decks, rank, suit, landlord, fixed,
                kitty_fixed=(), calls=None, seed=0, filters=None):
    """Table.from_hands with per-seat fixed cards; the rest is dealt seeded.

    `fixed[s]` lists cards seat s must hold; `filters[s](c)` (optional)
    restricts which cards the random fill may give seat s.
    """
    ff = calls is not None
    t0 = Table(players, decks, ff, rank, landlord, seed, house)
    pool = list(t0.deck)
    ncards = len(pool)
    ksize = t0.kitty_size
    hands = [[] for _ in range(players)]
    for s, cards in enumerate(fixed):
        for c in cards:
            pool.remove(c)
            hands[s].append(c)
    kitty = []
    for c in kitty_fixed:
        pool.remove(c)
        kitty.append(c)
    hand_size = (ncards - ksize) // players
    rng = random.Random(seed)
    rng.shuffle(pool)
    for s in range(players):
        need = hand_size - len(hands[s])
        assert need >= 0, (s, len(hands[s]), hand_size)
        taken = []
        rest = []
        for c in pool:
            if len(taken) < need and (filters is None or filters[s] is None
                                      or filters[s](c)):
                taken.append(c)
            else:
                rest.append(c)
        assert len(taken) == need, (s, need, len(taken))
        hands[s].extend(taken)
        pool = rest
    need_kitty = ksize - len(kitty)
    kitty.extend(pool[:need_kitty])
    pool = pool[need_kitty:]
    assert not pool, (len(pool), ksize, hand_size)
    return Table.from_hands(hands, sorted(kitty), rank=rank, suit=suit,
                            landlord=landlord, decks=decks, calls=calls,
                            house=house)


def partial_table(house, players, decks, rank, suit, landlord, hands, kitty,
                  calls=None):
    """Table.from_hands on a partial deck: only the given cards are in play.

    from_hands checks only that the cards come from the decks, so small
    hand-crafted endgame positions are legal; the flat dumper still records
    the full deck's copies, as the engine's Round does.
    """
    return Table.from_hands([list(h) for h in hands], list(kitty), rank=rank,
                            suit=suit, landlord=landlord, decks=decks,
                            calls=calls, house=house)


def run_steps(t, house, mirror, tag, out, rng, scripted=(), max_steps=2000):
    """Play a round out, dumping every step; scripted card lists come first."""
    step = 0
    scripted = [list(cards) for cards in scripted]
    while t.phase == "play" and step < max_steps:
        assert mirror.turn == t.turn, (tag, step, mirror.turn, t.turn)
        before = dump_flat(t, mirror, house)
        seat = mirror.turn
        if scripted:
            offered = scripted.pop(0)
        else:
            cands = candidates(t, 4)
            if not cands:
                break
            if rng.random() < THROW_BIAS:
                multi = [c for c in cands if len(c) > 1]
                if multi:
                    cands = multi
            offered = [int(c) for c in rng.choice(cands)]
        counted = [int(c) for c in t.play(offered)]
        mirror.record(t, seat, offered, counted)
        after = dump_flat(t, mirror, house)
        out.append({
            "id": f"{tag}-s{step}",
            "before": before,
            "cards": [int(c) for c in offered],
            "counted": counted,
            "after": after,
        })
        step += 1
    return step


def targeted(out, rng):
    """(a) Targeted failed-throw and friend-reveal scenarios."""
    # Pair of 5-spades plus a single 7-spades led by the landlord; seat 1
    # holds the 9 of spades, so the throw always draws an objection.
    # rank 0 (twos trump), suit 1 (hearts trump): spades are plain.
    fixed = [[3, 3, 5], [7], [], []]
    for tag, house in (("throw-default", PAGE),
                       ("throw-penalty", HouseRules(throw_penalty=True))):
        t = build_table(house, 4, 2, 0, 1, 0, fixed, seed=11)
        mirror = Mirror(4, t.turn)
        n = run_steps(t, house, mirror, tag, out, rng, scripted=[[3, 3, 5]])
        assert t.phase == "done", tag
        print(f"  {tag}: {n} steps")

    # Rainbow throw: four 5s and four 7s (one per suit) led; seat 1 holds
    # four 9s, which beat the fives unit. rank 0, no trump suit.
    fixed = [[3, 16, 29, 42, 5, 18, 31, 44], [7, 20, 33, 46], [], []]
    house = HouseRules(rainbow=4)
    t = build_table(house, 4, 2, 0, None, 0, fixed, seed=12)
    mirror = Mirror(4, t.turn)
    n = run_steps(t, house, mirror, "throw-rainbow", out, rng,
                  scripted=[[3, 16, 29, 42, 5, 18, 31, 44]])
    assert t.phase == "done", "throw-rainbow"
    print(f"  throw-rainbow: {n} steps")

    # Finding friends, single_join off and on: the landlord (seat 0, already
    # defending) leads the called card (the 2 of spades, card 0) and seat 1
    # follows with the other copy. Seat 1's fill excludes spades so the
    # scripted follow is forced. Without single_join the landlord consumes
    # their own call; with it the call passes to seat 1.
    fixed = [[0], [0], [], []]
    filters = [None, lambda c: not 0 <= c < 13 or c == 0, None, None]
    for tag, house in (("ff-reveal", PAGE),
                       ("ff-single-join", HouseRules(single_join=True))):
        t = build_table(house, 4, 2, 5, None, 0, fixed, calls=[[0, 0]],
                        seed=13, filters=filters)
        mirror = Mirror(4, t.turn)
        n = run_steps(t, house, mirror, tag, out, rng, scripted=[[0], [0]])
        assert t.phase == "done", tag
        print(f"  {tag}: {n} steps")

    # Rank jack, the last trick won by an attacker with a single jack: the
    # defenders fall back to two and the attackers take the kitty bonus.
    # Partial deck, one card a hand, so the only trick is the last: seat 0
    # (defending) leads the 2 of hearts, seat 1 (attacking) trumps in with
    # the jack of diamonds (rank 9, so jacks are trump).
    hands = [[13], [35], [14], [15]]
    kitty = [3, 3, 8, 8, 11, 11, 20, 21]
    for tag, house in (("jacks-fallen", HouseRules(jacks=True)),
                       ("jacks-fallen-power", HouseRules(jacks=True, power=True))):
        t = partial_table(house, 4, 2, 9, 0, 0, hands, kitty)
        mirror = Mirror(4, t.turn)
        n = run_steps(t, house, mirror, tag, out, rng,
                      scripted=[[13], [35], [14], [15]])
        assert t.phase == "done" and t.result["back_to_two"], tag
        print(f"  {tag}: {n} steps, bonus {t.result['kitty_bonus']}")

    # Kitty-bonus power contrast: the last lead is a triple (big = 3) won by
    # an attacker, so the bonus is k * 2*3 without power and k * 2**3 with.
    # Partial deck at three decks (a triple needs three copies), four cards
    # a hand: trick 1 is singles won by seat 1 (attacking), trick 2 is the
    # triple lead won by seat 3 (attacking).
    hands = [[27, 7, 9, 10], [31, 4, 4, 4], [28, 1, 2, 6], [30, 5, 5, 5]]
    kitty = [16, 21, 24, 42, 47, 11, 34, 37]
    scripted = [[27], [31], [28], [30], [4, 4, 4], [1, 2, 6], [5, 5, 5],
                [7, 9, 10]]
    for tag, house in (("power-off", PAGE), ("power-on", HouseRules(power=True))):
        t = partial_table(house, 4, 3, 0, 1, 0, hands, kitty)
        mirror = Mirror(4, t.turn)
        n = run_steps(t, house, mirror, tag, out, rng, scripted=scripted)
        assert t.phase == "done", tag
        print(f"  {tag}: {n} steps, bonus {t.result['kitty_bonus']}")


def playouts(out, rng):
    """(b) Seeded random playouts across house variants, to the round's end."""
    configs = [
        ("default", PAGE, 4, 2, 0, None, 0, None),
        ("throw-penalty", HouseRules(throw_penalty=True), 4, 2, 0, 1, 0, None),
        ("bombs", HouseRules(bombs="any"), 4, 4, 0, 0, 0, None),
        ("rainbow", HouseRules(rainbow=4), 4, 2, 0, None, 0, None),
        ("jacks", HouseRules(jacks=True), 4, 2, 9, 0, 0, None),
        ("single-join", HouseRules(single_join=True), 4, 2, 5, 1, 0, [[1, 0]]),
        ("friends", PAGE, 4, 2, 5, None, 0, [[0, 0]]),
        ("power", HouseRules(power=True), 4, 2, 0, 0, 0, None),
        ("bonus-ff", HouseRules(bonus=True), 4, 2, 5, 1, 0, [[1, 0]]),
        ("uncapped", HouseRules(uncapped=True), 4, 2, 0, 0, 0, None),
        ("even-steps", HouseRules(even_steps=True), 4, 2, 0, 0, 0, None),
    ]
    for tag, house, players, decks, rank, suit, landlord, calls in configs:
        seed = zlib.crc32(tag.encode()) % 100000
        t = build_table(house, players, decks, rank, suit, landlord,
                        [[] for _ in range(players)], calls=calls, seed=seed)
        if t.phase != "play":
            print(f"  skip {tag}: phase {t.phase}")
            continue
        mirror = Mirror(players, t.turn)
        n = run_steps(t, house, mirror, tag, out, rng)
        print(f"  {tag}: {n} steps, phase {t.phase}")


def main():
    rng = random.Random(20260427)
    out = []
    targeted(out, rng)
    playouts(out, rng)
    doc = {
        "meta": {
            "generator": "gen_fullplay5_gt.py",
            "note": ("per-step full-play ground truth: flat state before, cards "
                     "offered, cards that counted, flat state after; thrown, "
                     "tricks, jack, known, and done-state turn/trick are "
                     "mirrored alongside the engine Table API"),
            "throw_bias": THROW_BIAS,
        },
        "steps": out,
    }
    with open(OUT, "w") as f:
        json.dump(doc, f)
    n_fail = sum(1 for s in out if len(s["counted"]) < len(s["cards"]))
    n_done = sum(1 for s in out if s["after"]["phase"] == "done")
    print(f"wrote {OUT} {os.path.getsize(OUT)} bytes, {len(out)} steps, "
          f"{n_fail} failed throws, {n_done} round-ending steps")


if __name__ == "__main__":
    main()
