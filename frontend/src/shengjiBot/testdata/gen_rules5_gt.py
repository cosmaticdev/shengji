#!/usr/bin/env python3
"""Ground truth for the JS rules port, format 5: the Rules API of the NEW engine.

Run with the NEW engine installed (venv-sjb5):
  C:/Users/cael/AppData/Local/Temp/venv-sjb5/Scripts/python.exe gen_rules5_gt.py

Writes format5_rules.json next to this script. Covers the Rules API
(effective_suit/strength/units/is_legal_lead/is_legal_follow/winner/check_throw)
across trump configurations and trick-rule policies (protect, throw_win,
tractor width/length, bombs, rainbow), including rainbow and bomb situations.
Seeded, so re-running reproduces the file byte for byte.

Policy tuple order = HouseRules.trick_rules() = (protect, throw_win, width,
length, bombs, rainbow), with width/length relative to two pairs.
"""
import json
import os
import random

from shengji_bot.engine.rules import Rules

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "format5_rules.json")

SUITS = [None, 0, 1, 2, 3]
RANKS = [0, 5, 12]
# (protect, throw_win, width, length, bombs, rainbow)
POLICIES = [
    (0, 0, 0, 0, 0, 0),  # default
    (1, 0, 0, 0, 0, 0),  # protect longer
    (2, 0, 0, 0, 0, 0),  # protect tractors
    (3, 0, 0, 0, 0, 0),  # protect both
    (4, 0, 0, 0, 0, 0),  # protect all
    (0, 1, 0, 0, 0, 0),  # throw_win highest
    (0, 2, 0, 0, 0, 0),  # throw_win longest
    (0, 0, 1, 0, 0, 0),  # tractor width 3
    (0, 0, 0, 1, 0, 0),  # tractor length 3
    (0, 0, -1, -1, 0, 0),  # tractor width/length 1 (singles tractors)
    (0, 0, 0, 0, 1, 0),  # bombs any
    (0, 0, 0, 0, 2, 0),  # bombs follow
    (0, 0, 0, 0, 0, 4),  # rainbow 4
    (0, 0, 0, 0, 0, 5),  # rainbow 5
]


def rand_hand(rng, n, decks=2):
    hand = []
    for _ in range(n):
        hand.append(rng.randrange(54))
    out = []
    for c in hand:
        if out.count(c) < decks:
            out.append(c)
    return out


def units_of(R, cards):
    return R.units(cards)


def gen_case(rank, suit, policy, rng):
    R = Rules(rank, suit, policy)
    es = [R.effective_suit(c) for c in range(54)]
    st = [R.strength(c) for c in range(54)]

    # units of random one-suit and mixed plays
    unit_cases = []
    for _ in range(40):
        n = rng.randrange(1, 9)
        cards = sorted(rand_hand(rng, n))
        unit_cases.append({"cards": cards, "units": units_of(R, cards)})
    # structured plays: pairs, tractors, throws
    structured = []
    for _ in range(30):
        s = rng.randrange(4)
        r0 = rng.randrange(0, 11)
        cards = []
        for k in range(rng.randrange(1, 4)):
            r = r0 + k
            if r > 12:
                break
            for _ in range(rng.randrange(1, 3)):
                cards.append(s * 13 + r)
        cards = sorted(cards)
        if cards:
            structured.append({"cards": cards, "units": units_of(R, cards)})

    # legality: random hands, random leads and follows
    legal = []
    for _ in range(60):
        hand = sorted(rand_hand(rng, rng.randrange(4, 20)))
        lead_n = rng.randrange(1, 6)
        lead = sorted(rand_hand(rng, lead_n))
        follow = sorted(rand_hand(rng, lead_n))
        try:
            ill = R.is_legal_lead(hand, lead)
        except ValueError:
            continue
        try:
            ilf = R.is_legal_follow(hand, lead, follow)
        except ValueError:
            ilf = None
        legal.append(
            {
                "hand": hand,
                "lead": lead,
                "follow": follow,
                "is_legal_lead": ill,
                "is_legal_follow": ilf,
            }
        )

    # winner of random tricks
    winners = []
    for _ in range(40):
        nplays = rng.randrange(2, 5)
        lead_n = rng.randrange(1, 5)
        lead = sorted(rand_hand(rng, lead_n))
        plays = [lead]
        for _ in range(nplays - 1):
            plays.append(sorted(rand_hand(rng, lead_n)))
        try:
            w = R.winner(plays)
        except ValueError:
            continue
        winners.append({"plays": plays, "winner": w})

    # check_throw
    throws = []
    for _ in range(25):
        cards = sorted(rand_hand(rng, rng.randrange(2, 8)))
        others = [sorted(rand_hand(rng, rng.randrange(3, 12))) for _ in range(3)]
        try:
            res = R.check_throw(cards, others)
        except ValueError:
            continue
        throws.append({"cards": cards, "others": others, "result": res})

    return {
        "rank": rank,
        "suit": suit,
        "policy": list(policy),
        "es": es,
        "strength": st,
        "unit_cases": unit_cases,
        "structured": structured,
        "legal": legal,
        "winners": winners,
        "throws": throws,
    }


def rainbow_case(rng):
    """A rainbow policy with hands/plays built to form and answer rainbows."""
    policy = (0, 0, 0, 0, 0, 4)
    rank, suit = 0, None  # twos trump, no-trump suit
    R = Rules(rank, suit, policy)
    es = [R.effective_suit(c) for c in range(54)]
    st = [R.strength(c) for c in range(54)]

    unit_cases = []
    legal = []
    winners = []
    throws = []

    # rank r across the four suits: cards s*13+r for s in 0..3 (r != 0 = trump rank)
    def rank_cards(r, copies=1):
        out = []
        for s in range(4):
            for _ in range(copies):
                out.append(s * 13 + r)
        return sorted(out)

    # A 4-card rainbow (one of rank 5 in each suit) and a 5-card one (rainbow=4
    # needs >=4 per rank; a second copy of one suit still has 4 suits).
    for r in (5, 7, 9):
        rb = rank_cards(r, 1)
        unit_cases.append({"cards": rb, "units": units_of(R, rb)})
        rb2 = rank_cards(r, 1) + [r]  # extra spade copy -> 5 cards, 4 suits
        rb2 = sorted(rb2)
        unit_cases.append({"cards": rb2, "units": units_of(R, rb2)})
        # two ranks -> a 2-unit rainbow throw
        rb_two = sorted(rank_cards(r, 1) + rank_cards(r + 1, 1))
        unit_cases.append({"cards": rb_two, "units": units_of(R, rb_two)})

    # legality: rainbow lead, rainbow follow, non-rainbow follow
    hand = sorted(rank_cards(5, 1) + rank_cards(6, 1) + [1, 2, 3, 14, 15])
    lead = rank_cards(5, 1)
    legal.append(
        {
            "hand": hand,
            "lead": lead,
            "follow": rank_cards(6, 1),
            "is_legal_lead": R.is_legal_lead(hand, lead),
            "is_legal_follow": R.is_legal_follow(hand, lead, rank_cards(6, 1)),
        }
    )
    # follow that cannot fit the rainbow (not enough of one rank)
    legal.append(
        {
            "hand": hand,
            "lead": lead,
            "follow": [1, 14, 27, 40],
            "is_legal_lead": R.is_legal_lead(hand, lead),
            "is_legal_follow": R.is_legal_follow(hand, lead, [1, 14, 27, 40]),
        }
    )
    # a mixed-suit non-rainbow lead is illegal
    legal.append(
        {
            "hand": hand,
            "lead": [5, 6, 18, 31],
            "follow": [5, 6, 18, 31],
            "is_legal_lead": R.is_legal_lead(hand, [5, 6, 18, 31]),
            "is_legal_follow": None,
        }
    )

    # winners: rainbow lead beaten by a higher rainbow answer
    w_plays = [rank_cards(5, 1), rank_cards(6, 1), rank_cards(4, 1), rank_cards(7, 1)]
    try:
        winners.append({"plays": w_plays, "winner": R.winner(w_plays)})
    except ValueError:
        pass
    # rainbow throw (two ranks) answered
    w2 = [sorted(rank_cards(5, 1) + rank_cards(6, 1)), sorted(rank_cards(7, 1) + rank_cards(8, 1))]
    try:
        winners.append({"plays": w2, "winner": R.winner(w2)})
    except ValueError:
        pass

    # check_throw on a rainbow throw
    thr_cards = sorted(rank_cards(5, 1) + rank_cards(6, 1))
    others = [rank_cards(7, 1), [1, 2, 3], rank_cards(9, 1)]
    try:
        throws.append({"cards": thr_cards, "others": others, "result": R.check_throw(thr_cards, others)})
    except ValueError:
        pass

    return {
        "rank": rank,
        "suit": suit,
        "policy": list(policy),
        "es": es,
        "strength": st,
        "unit_cases": unit_cases,
        "structured": [],
        "legal": legal,
        "winners": winners,
        "throws": throws,
    }


def bomb_case(rng):
    """Bombs policies with hands/plays built around bombs.

    rank=0 (twos trump), suit=0 (spades trump). Card 1 = three of spades
    (trump); card 18 = seven of hearts, 31 = seven of diamonds, 44 = seven of
    clubs (plain suits). A bomb is four identical cards; a follow must match
    the led size, so bombs only follow leads of four or more cards.
    """
    cases = []
    for policy in ((0, 0, 0, 0, 1, 0), (0, 0, 0, 0, 2, 0)):  # bombs any / follow
        R = Rules(0, 0, policy)
        es = [R.effective_suit(c) for c in range(54)]
        st = [R.strength(c) for c in range(54)]
        unit_cases = []
        legal = []
        winners = []

        bomb_h = [18, 18, 18, 18]  # hearts
        bomb_d = [31, 31, 31, 31]  # diamonds
        bomb_s = [1, 1, 1, 1]  # spades = trump
        unit_cases.append({"cards": bomb_h, "units": units_of(R, bomb_h)})

        hand = sorted(bomb_h + bomb_d + [2, 3, 14, 15, 16])

        def legal_entry(h, lead, follow):
            # The recorded lead is the same one is_legal_follow is computed with.
            return {
                "hand": sorted(h),
                "lead": sorted(lead),
                "follow": sorted(follow),
                "is_legal_lead": R.is_legal_lead(h, lead),
                "is_legal_follow": R.is_legal_follow(h, lead, follow),
            }

        # A bomb lead is legal (four of a kind, one suit); a bomb follows a
        # same-size bomb lead.
        legal.append(legal_entry(hand, bomb_h, bomb_h))
        # A bomb cannot follow a smaller lead (size must match).
        legal.append(legal_entry(hand, [1, 1], bomb_h))
        # Bomb follows a 4-card trump lead: any-suit bomb allowed under bombs=1;
        # under bombs=2 only when following suit, trump, or void in the led suit.
        legal.append(legal_entry(hand, [2, 2, 2, 2], bomb_h))  # trump lead
        legal.append(legal_entry(hand, bomb_d, bomb_h))  # diamonds lead, hearts bomb
        # Bomb in the led suit (hearts lead, hearts bomb).
        lead_h = [19, 19, 19, 19]  # four eights of hearts
        hand2 = sorted(bomb_h + bomb_d + lead_h + [2, 3])
        legal.append(legal_entry(hand2, lead_h, bomb_h))

        # Winners: a bomb beats a plain 4-card lead; higher bomb beats lower;
        # cross-suit bombs are ordered by the reference's global card order.
        for plays in (
            [lead_h, bomb_d],
            [bomb_h, [19, 19, 19, 19]],
            [bomb_h, bomb_d],
            [bomb_d, bomb_h],
            [lead_h, bomb_s],
        ):
            try:
                winners.append({"plays": plays, "winner": R.winner(plays)})
            except ValueError:
                pass

        cases.append(
            {
                "rank": 0,
                "suit": 0,
                "policy": list(policy),
                "es": es,
                "strength": st,
                "unit_cases": unit_cases,
                "structured": [],
                "legal": legal,
                "winners": winners,
                "throws": [],
            }
        )
    return cases


def main():
    rng = random.Random(20260426)
    cases = []
    for rank in RANKS:
        for suit in SUITS:
            for policy in POLICIES:
                # skip rainbow policies on the general sweep (covered separately)
                if policy[5] and (rank, suit) not in ((0, None),):
                    continue
                cases.append(gen_case(rank, suit, policy, rng))
    cases.append(rainbow_case(rng))
    cases.extend(bomb_case(rng))

    with open(OUT, "w") as f:
        json.dump({"cases": cases}, f)
    n_legal = sum(len(c["legal"]) for c in cases)
    n_units = sum(len(c["unit_cases"]) + len(c["structured"]) for c in cases)
    n_win = sum(len(c["winners"]) for c in cases)
    n_thr = sum(len(c["throws"]) for c in cases)
    print(
        "wrote", OUT, os.path.getsize(OUT), "bytes,",
        len(cases), "configs;",
        n_units, "unit cases,", n_legal, "legal,", n_win, "winners,", n_thr, "throws",
    )


if __name__ == "__main__":
    main()
