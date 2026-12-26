#!/usr/bin/env python3
"""Ground truth for the JS agent port (format 5): full decision outputs.

Run with the NEW engine installed (venv-sjb5):
  C:/Users/cael/AppData/Local/Temp/venv-sjb5/Scripts/python.exe gen_agent5_gt.py

Reads format5_engine.json (gen_engine5_gt.py), rebuilds each play position in
the NEW engine by replaying it from a reconstructed initial deal, VERIFIES the
rebuild against the fixture's own per-tier state features and candidate lists,
and dumps the engine agent's decisions on the verified positions:

  - "play": choosePlay (the chosen cards) and the full ranked scoring
    (rank_plays: [(cards, q)] best first) on every play position, for all six
    levels (tiers 1..5; level5/6 run network-only via Model.agent(search=False),
    which is the browser configuration).
  - "setup": chooseBid / chooseBury / chooseCall decisions on draw, steal, bury
    and call positions produced by driving fresh tables with the level-1 agent,
    dumped for every level. Each entry carries the flat state (enough for
    roundFromFlatState to rebuild the RoundView) and the bid history (for
    bade/bade_n).
  - "eps": decisions with eps > 0 from a seeded Player RNG, pinning the
    splitmix64 draw sequence (one rnd_unit gate draw, then rnd_below(n)).
  - "rng": raw splitmix64 streams (rnd / rnd_unit / rnd_below) from a
    reimplementation of game.pyx's Rng, for direct RNG unit tests.

Writes format5_agent.json next to this script. Seeded, so re-running
reproduces the file byte for byte.
"""
import json
import os
from pathlib import Path

from shengji_bot.engine.game import Table
from shengji_bot.engine.agent import Player
from shengji_bot.engine.moves import candidates
from shengji_bot.engine.features import state_features
from shengji_bot.model import load_model
from shengji_bot.house import HouseRules, PAGE, SITE

HERE = Path(__file__).resolve().parent
ENGINE5 = HERE / "format5_engine.json"
OUT = HERE / "format5_agent.json"
MODELS = Path("C:/Users/cael/Desktop/shengji/frontend/static/models")

LEVELS = ["level1", "level2", "level3", "level4", "level5", "level6"]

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


def house_from_dict(d):
    kw = {f: d[f] for f in HOUSE_FIELDS}
    kw["lowest"] = tuple(kw["lowest"])
    return HouseRules(**kw)


def card_points(c):
    if c >= 52:
        return 0
    r = c % 13
    if r == 3:
        return 5
    return 10 if r in (8, 11) else 0


# ------------------------------------------------------- position reconstruction


def reconstruct(flat):
    """Rebuild the engine Table for a format5_engine.json flat state by
    replaying it from a reconstructed initial deal."""
    house = house_from_dict(flat["house"])
    n = flat["players"]
    played = {}
    for s, cards in flat["history"] + flat["trick"]:
        played.setdefault(s, []).extend(cards)
    init_hands = [sorted(flat["hands"][s] + played.get(s, [])) for s in range(n)]
    kitty = sorted(flat["kitty"])
    calls = None
    if flat["finding_friends"]:
        times = {}
        for s, cs in flat["history"] + flat["trick"]:
            for c in cs:
                times[c] = times.get(c, 0) + 1
        calls = []
        for card, fskip, fseat in flat["calls"]:
            if fseat is not None:
                raise ValueError("revealed friend: ambiguous original nth")
            calls.append((card, fskip + times.get(card, 0)))
    t = Table.from_hands(
        init_hands, kitty, rank=flat["rank"], suit=flat["trump_suit"],
        landlord=flat["landlord"], decks=flat["decks"], calls=calls, house=house)
    for s, cards in flat["history"] + flat["trick"]:
        if t.turn != s:
            raise ValueError(f"turn mismatch: engine {t.turn} vs flat {s}")
        t.play(list(cards))
    return t


def verify_position(t, pos):
    """Check the rebuild against the fixture's own per-tier features/candidates."""
    flat = pos["flat"]
    if t.phase != flat["phase"] or t.turn != flat["turn"]:
        return False
    for tier in (1, 2, 3, 4, 5):
        gt = pos["tiers"][str(tier)]
        if [int(v) for v in state_features(t, flat["turn"], tier)] != gt["state_features"]:
            return False
        if [[int(c) for c in cand] for cand in candidates(t, tier)] != gt["candidates"]:
            return False
    return True


# ------------------------------------------------------------------ flat states


def flat_state(t, house, bids):
    """Everything roundFromFlatState needs to rebuild this RoundView, plus the
    bid history (for bade/bade_n) and fines."""
    deck = list(t.deck)
    copies = [deck.count(c) for c in range(54)]
    trick = [[int(s), [int(c) for c in cards]] for s, cards in t.trick]
    played = len(trick)
    history = [[int(s), [int(c) for c in cards]] for s, cards in t.history]
    history = history[: len(history) - played]
    turn = t.turn
    return {
        "phase": t.phase,
        "turn": turn if turn is not None else -1,
        "players": t.players,
        "decks": t.decks,
        "rank": t.rank,
        "landlord": t.landlord if t.landlord is not None else -1,
        "finding_friends": t.finding_friends,
        "open_seat": bool(t.opening),
        "trump_suit": t.trump_suit,
        "top_bid": list(t.top_bid) if t.top_bid else None,
        "bids": [list(b) for b in bids],
        "kitty_size": t.kitty_size,
        "teams": list(t.teams),
        "points": list(t.points),
        "fines": list(t.fines),
        "hands": [[int(c) for c in t.hand(s)] for s in range(t.players)],
        "kitty": [int(c) for c in t.kitty()],
        "trick": trick,
        "trick_winner": t.trick_winner,
        "calls": [list(c) for c in t.calls],
        "history": history,
        "house": house_dict(house),
        "copies": copies,
        # t.burier hides the value during the draw phase, but the engine's
        # R.burier equals R.landlord there (round_init sets it, and nothing
        # changes it until the kitty is taken), and the steal rule's table
        # flags read it.
        "burier": (t.burier if t.burier is not None
                   else (t.landlord if t.landlord is not None else -1)),
        "ranks": list(t.ranks),
        "total": sum(card_points(c) for c in deck),
        "drawn": t.drawn,
        "loose": True,
    }


def normalize_choice(choice):
    """Player.choose's (phase, details) into a JSON-able decision."""
    phase, details = choice
    if phase == "play":
        return [int(c) for c in details]
    if phase in ("draw", "steal"):
        return None if details is None else [int(details[0]), int(details[1])]
    if phase == "bury":
        return [int(c) for c in details]
    if phase == "call":
        return [[int(c), int(k)] for c, k in details]
    raise ValueError(f"bad phase {phase}")


# --------------------------------------------------------------------- driving


def drive_config(tag, house, players, decks, ff, rank, landlord, seed, models,
                 ranks=None, cap=60):
    """Drive a fresh table from the draw to the play phase with the level-1
    agent, dumping every setup decision point for every level."""
    out = []
    t = Table(players, decks, ff, rank, landlord, seed, house, ranks)
    driver = Player(models["level1"].agent(search=False), seed=999)
    choosers = {name: Player(m.agent(search=False), seed=0)
                for name, m in models.items()}
    bids = []
    step = 0
    while t.phase not in ("play", "done") and step < cap:
        phase = t.phase
        kind = "bid" if phase in ("draw", "steal") else phase
        flat = flat_state(t, house, bids)
        entry = {
            "id": f"{tag}-{phase}-{step}",
            "kind": kind,
            "phase": phase,
            "flat": flat,
            "decisions": {name: normalize_choice(p.choose(t))
                          for name, p in choosers.items()},
        }
        out.append(entry)
        # Advance with the driver's own choice. Capture the acting seat before
        # the action, which moves the turn.
        seat = t.turn
        did = driver.choose(t)[1]
        if phase in ("draw", "steal"):
            if did is None:
                t.pass_bid()
            else:
                t.bid(int(did[0]), int(did[1]))
                bids.append((int(seat), int(did[0]), int(did[1])))
        elif phase == "bury":
            t.bury([int(did[0])])
        elif phase == "call":
            t.call(int(did[0][0]), int(did[0][1]))
        step += 1
    return out


# --------------------------------------------------- constructed view positions


def view_position(tag, phase, seat, house, models, players=4, decks=2, ff=False,
                  rank=0, landlord=0, suit=0, bids=(), burier=None, seed=5,
                  calls=(), ranks=None):
    """Construct one setup position with Table.from_view (deterministic, seed 0)
    and dump it for every level. Used for cases driving reaches only rarely:
    the steal phase, friend calls, and a burier who is not the landlord."""
    t0 = Table(players, decks, ff, rank, landlord if landlord is not None else 0,
               seed, house, ranks)
    deck = list(t0.deck)
    ksize = t0.kitty_size
    dealt = len(deck) - ksize
    per = dealt // players
    hands = [deck[i * per:(i + 1) * per] for i in range(players)]
    kitty = sorted(deck[dealt:])
    hand = list(hands[seat])
    if phase == "bury":
        hand = hand + kitty  # the burier holds the kitty while burying
    t = Table.from_view(
        seat, sorted(hand), phase=phase, players=players, decks=decks,
        finding_friends=ff, rank=rank, ranks=ranks, landlord=landlord, suit=suit,
        bids=bids, burier=burier,
        kitty=(kitty if phase in ("steal", "call", "play") else None),
        calls=calls, house=house)
    for card, nth in calls:
        if t.phase == "call":
            t.call(card, nth)
    if t.phase != phase:
        raise ValueError(f"{tag}: wanted phase {phase}, got {t.phase}")
    choosers = {name: Player(m.agent(search=False), seed=0)
                for name, m in models.items()}
    return {
        "id": tag,
        "kind": "bid" if phase in ("draw", "steal") else phase,
        "phase": t.phase,
        "flat": flat_state(t, house, bids),
        "decisions": {name: normalize_choice(p.choose(t))
                      for name, p in choosers.items()},
    }


def view_configs(models):
    steal = HouseRules(steal=True)
    specs = []
    # Bury positions where the burier is not the landlord (a stolen kitty).
    for i, (seat, lord, suit) in enumerate([(2, 0, 0), (3, 0, 1), (1, 2, 3)]):
        specs.append(dict(tag=f"view-bury-stolen-{i}", phase="bury", seat=seat,
                          house=steal, rank=0, landlord=lord, suit=suit,
                          bids=[(lord, 5, 1)], burier=seat, seed=10 + i))
    # Steal-phase bid decisions, various seats and standing bids.
    for i, (seat, bid) in enumerate([(1, (0, 5, 1)), (2, (0, 5, 2)), (3, (1, 0, 1)),
                                     (1, (2, 52, 2))]):
        specs.append(dict(tag=f"view-steal-{i}", phase="steal", seat=seat,
                          house=steal, rank=0, landlord=0, suit=0, bids=[bid],
                          burier=0, seed=20 + i))
    # Friend-call positions across friend_cards rules, some with calls placed.
    specs.append(dict(tag="view-call-plain", phase="call", seat=0, house=PAGE,
                      ff=True, rank=5, landlord=0, suit=None, bids=[(0, 18, 1)],
                      burier=0, seed=30))
    specs.append(dict(tag="view-call-any", phase="call", seat=0,
                      house=HouseRules(friend_cards="any"), ff=True, rank=5,
                      landlord=0, suit=2, bids=[(0, 18, 1)], burier=0, seed=31))
    specs.append(dict(tag="view-call-any-placed", phase="call", seat=0,
                      house=HouseRules(friend_cards="any", friends=2), players=6,
                      decks=3, ff=True, rank=5, landlord=0, suit=2,
                      bids=[(0, 18, 1)], burier=0, calls=[(50, 0)], seed=32))
    specs.append(dict(tag="view-call-not-highest", phase="call", seat=0,
                      house=HouseRules(friend_cards="not-highest"), ff=True,
                      rank=12, landlord=0, suit=1, bids=[(0, 25, 1)], burier=0,
                      seed=33))
    specs.append(dict(tag="view-call-no-points", phase="call", seat=0,
                      house=HouseRules(friend_cards="no-points"), ff=True,
                      rank=12, landlord=0, suit=1, bids=[(0, 25, 1)], burier=0,
                      seed=34))
    # Six-player finding-friends with two friends to name.
    specs.append(dict(tag="view-call-six", phase="call", seat=0,
                      house=HouseRules(friends=2), players=6, decks=3, ff=True,
                      rank=5, landlord=0, suit=1, bids=[(0, 18, 1)], burier=0,
                      seed=35))
    out = []
    for spec in specs:
        tag = spec.pop("tag")
        try:
            out.append(view_position(tag, models=models, **spec))
        except Exception as e:
            print(f"  skip {tag}: {e}")
    return out


# ------------------------------------------------------- failed-throw positions


def failed_throw_position(tag, house, models, trump_rank, trump_suit, plain_suit,
                          pair_a, pair_b, beat_rank):
    """Build a position where the landlord's two-pair throw fails (an opponent
    beats one unit), so throw-penalty fines are on the board. Returns the flat,
    the per-tier state features (to prove the rebuild) and per-level decisions.

    The flat format cannot record the `known[]` card memory a failed throw
    produces (the returned cards are shown), and `known` feeds only the tier-5
    feature block — so these positions are exact at tiers 1..4, not tier 5.
    """
    def cid(suit, rank):
        return suit * 13 + rank

    counts = {c: 2 for c in range(54)}
    hands = [[], [], [], []]

    def take(seat, card, n):
        for _ in range(n):
            assert counts[card] > 0, (tag, card)
            counts[card] -= 1
            hands[seat].append(card)

    # Landlord (seat 0) holds two non-adjacent plain-suit pairs (a 2-unit throw);
    # seat 1 holds a higher plain-suit pair that beats the second unit.
    take(0, cid(plain_suit, pair_a), 2)
    take(0, cid(plain_suit, pair_b), 2)
    take(1, cid(plain_suit, beat_rank), 2)
    remaining = [c for c in range(54) for _ in range(counts[c])]
    kitty = sorted(remaining[-8:])
    rest = remaining[:-8]
    idx = 0
    for s in range(4):
        while len(hands[s]) < 25 and idx < len(rest):
            hands[s].append(rest[idx])
            idx += 1
    assert idx == len(rest), (tag, idx, len(rest))
    t = Table.from_hands([sorted(h) for h in hands], kitty, rank=trump_rank,
                         suit=trump_suit, landlord=0, decks=2, house=house)
    lead = sorted([cid(plain_suit, pair_a)] * 2 + [cid(plain_suit, pair_b)] * 2)
    before = list(t.fines)
    result = t.play(lead)
    if len(result) == len(lead) or t.fines == before:
        raise ValueError(f"{tag}: throw did not fail")
    choosers = {name: Player(m.agent(search=False), seed=0)
                for name, m in models.items()}
    return {
        "id": tag,
        "flat": flat_state(t, house, []),
        "state_features": {str(tier): [int(v) for v in state_features(t, t.turn, tier)]
                           for tier in (1, 2, 3, 4, 5)},
        "state_features_seat": t.turn,
        "decisions": {name: normalize_choice(p.choose(t))
                      for name, p in choosers.items()},
    }


def fines_configs(models):
    house = HouseRules(throw_penalty=True)
    specs = [
        # (tag, trump_rank, trump_suit, plain_suit, pair_a, pair_b, beat_rank)
        ("fines-hearts", 0, 0, 1, 1, 4, 5),
        ("fines-diamonds", 0, 0, 2, 2, 5, 6),
        ("fines-clubs", 5, 1, 3, 0, 3, 4),
        ("fines-spades", 12, 2, 0, 1, 4, 6),
    ]
    out = []
    for tag, tr, ts, ps, pa, pb, br in specs:
        try:
            out.append(failed_throw_position(tag, house, models, tr, ts, ps, pa, pb, br))
        except Exception as e:
            print(f"  skip {tag}: {e}")
    return out


# ------------------------------------------------------------------ splitmix64

MASK64 = (1 << 64) - 1


def rnd_stream(seed, n):
    """The raw uint64 stream of game.pyx's Rng (splitmix64), Player seed mask."""
    s = seed & (2**63 - 1)
    out = []
    for _ in range(n):
        s = (s + 0x9E3779B97F4A7C15) & MASK64
        z = s
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
        out.append((z ^ (z >> 31)) & MASK64)
    return out


def rng_cases():
    cases = []
    for seed in (1, 42, 123456789):
        rnds = rnd_stream(seed, 8)
        cases.append({"seed": seed, "kind": "rnd",
                      "values": [str(v) for v in rnds]})
        cases.append({"seed": seed, "kind": "unit",
                      "values": [(v >> 11) * (1.0 / 2**53) for v in rnds]})
        for n in (2, 7, 160):
            cases.append({"seed": seed, "kind": "below", "n": n,
                          "values": [((v >> 32) * n) >> 32 for v in rnds]})
    return cases


# ------------------------------------------------------------------------ main


def main():
    models = {name: load_model(MODELS / f"{name}.npz") for name in LEVELS}
    meta_levels = {
        name: {
            "tier": m.tier,
            "goal": [float(g) for g in m.goal],
            "worlds": m.worlds,
        }
        for name, m in models.items()
    }

    # -- play decisions on the format5_engine.json positions --
    doc = json.load(open(ENGINE5))
    play = []
    skipped = []
    for pos in doc["positions"]:
        try:
            t = reconstruct(pos["flat"])
        except Exception as e:
            skipped.append((pos["id"], f"reconstruct: {e}"))
            continue
        if not verify_position(t, pos):
            skipped.append((pos["id"], "verify mismatch"))
            continue
        seat = pos["flat"]["turn"]
        for name, m in models.items():
            p = Player(m.agent(search=False), seed=0)
            choice = p.choose(t)
            assert choice[0] == "play", (pos["id"], choice[0])
            ranked = p.rank_plays(t)
            play.append({
                "id": pos["id"],
                "level": name,
                "choice": [int(c) for c in choice[1]],
                "ranked": [[[int(c) for c in cards], float(q)]
                           for cards, q in ranked],
            })
    print(f"play: {len(play)} decisions, skipped {len(skipped)}")
    for sid, why in skipped[:10]:
        print(f"  skip {sid}: {why}")

    # -- setup decisions on driven tables --
    setup = []
    configs = [
        ("default-closed", PAGE, 4, 2, False, 0, 0, 42, None),
        ("default-open", PAGE, 4, 2, False, 0, None, 43, None),
        ("default-open-ranks", PAGE, 4, 2, False, 0, None, 44, [0, 5, 9, 12]),
        ("site", SITE, 4, 2, False, 0, 0, 45, None),
        ("friends", PAGE, 4, 2, True, 5, 0, 46, None),
        ("friends-any", HouseRules(friend_cards="any"), 4, 2, True, 5, 0, 47, None),
        ("friends-not-highest", HouseRules(friend_cards="not-highest"), 4, 2, True, 12, 0, 48, None),
        ("steal", HouseRules(steal=True), 4, 2, False, 0, 0, 2, None),
        ("steal-b", HouseRules(steal=True), 4, 2, False, 0, 0, 36, None),
        ("reinforce-match", HouseRules(reinforce="match"), 4, 2, False, 0, 0, 46, None),
        ("bidding-suit", HouseRules(bidding="suit"), 4, 2, False, 0, 0, 49, None),
        ("joker-never", HouseRules(joker_bids="never"), 4, 2, False, 0, 0, 50, None),
        ("notrump", PAGE, 4, 2, False, 13, 0, 51, None),
        ("six-players", PAGE, 6, 3, False, 0, 0, 52, None),
        ("big-table", HouseRules(kitty=12, protect="both", bombs="any",
                                 rainbow=4, steal=True, jacks=True),
         6, 4, 9, 2, 0, 53, None),
    ]
    for tag, house, players, decks, ff, rank, landlord, seed, ranks in configs:
        try:
            entries = drive_config(tag, house, players, decks, ff, rank,
                                   landlord, seed, models, ranks)
        except Exception as e:
            print(f"  skip config {tag}: {e}")
            continue
        setup.extend(entries)
        kinds = {}
        for e in entries:
            kinds[e["kind"]] = kinds.get(e["kind"], 0) + 1
        print(f"  {tag}: {len(entries)} positions {kinds}")
    for entry in view_configs(models):
        setup.append(entry)
        print(f"  {entry['id']}: phase={entry['phase']} "
              f"level1={entry['decisions']['level1']}")
    print(f"setup: {len(setup)} positions")

    # -- old format-3 models, loaded through the NEW engine (which zero-pads
    # their first layers to the current format, as padModelToCurrent does) --
    old_models = {f"old{n}": load_model(HERE / f"level{n}.npz") for n in (1, 3, 5)}
    old_play = []
    for pos in doc["positions"][::8]:
        try:
            t = reconstruct(pos["flat"])
        except Exception:
            continue
        if not verify_position(t, pos):
            continue
        for name, m in old_models.items():
            p = Player(m.agent(search=False), seed=0)
            choice = p.choose(t)
            old_play.append({"id": pos["id"], "level": name,
                             "choice": [int(c) for c in choice[1]]})
    print(f"old-model play: {len(old_play)} decisions")

    # -- failed-throw positions (throw-penalty fines on the board) --
    fines = fines_configs(models)
    for entry in fines:
        print(f"  {entry['id']}: turn={entry['state_features_seat']} "
              f"fines={entry['flat']['fines']} level1={entry['decisions']['level1']}")
    print(f"fines: {len(fines)} positions")

    # -- eps decisions with a seeded RNG --
    eps = []
    eps_positions = [doc["positions"][i] for i in (0, 40, 80, 120)]
    for pos in eps_positions:
        t = reconstruct(pos["flat"])
        if not verify_position(t, pos):
            continue
        seat = pos["flat"]["turn"]
        for name in ("level1", "level6"):
            m = models[name]
            for epsv in (1.0, 0.5, 0.25):
                for seed in (1, 2, 3):
                    p = Player(m.agent(eps=epsv, search=False), seed=seed)
                    choice = p.choose(t)
                    eps.append({
                        "id": pos["id"], "level": name, "eps": epsv,
                        "seed": seed, "kind": "play",
                        "choice": [int(c) for c in choice[1]],
                    })
    # A stream-continuity chain: one Player, several positions in order.
    for name in ("level1", "level6"):
        m = models[name]
        p = Player(m.agent(eps=0.5, search=False), seed=7)
        chain = []
        for pos in eps_positions:
            t = reconstruct(pos["flat"])
            choice = p.choose(t)
            chain.append({"id": pos["id"], "choice": [int(c) for c in choice[1]]})
        eps.append({"id": "chain", "level": name, "eps": 0.5, "seed": 7,
                    "kind": "chain", "chain": chain})
    print(f"eps: {len(eps)} entries")

    out = {
        "meta": {
            "generator": "gen_agent5_gt.py",
            "levels": meta_levels,
            "note": ("agent decisions vs the NEW engine: play choices + ranked "
                     "scores on format5_engine.json positions; setup "
                     "bid/bury/call decisions on driven tables; eps>0 seeded "
                     "decisions; raw splitmix64 streams"),
        },
        "play": play,
        "setup": setup,
        "old_play": old_play,
        "fines": fines,
        "eps": eps,
        "rng": rng_cases(),
    }
    with open(OUT, "w") as f:
        json.dump(out, f)
    print(f"wrote {OUT} {os.path.getsize(OUT)} bytes")


if __name__ == "__main__":
    main()
