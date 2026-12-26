# FORMAT-5 FEATURE ADDITIONS — Byte-Exact Porting Specification

**Scope:** NEW clone `C:\Users\cael\AppData\Local\Temp\Shengji-Bot-new` (model `FORMAT = 5`, `shengji_bot/model.py:14`). All citations are relative to that root. Every byte below was **additionally verified empirically** by running the clone's own built extension (`build/lib.win-amd64-cpython-313/*.pyd`) read-only (`PYTHONDONTWRITEBYTECODE=1`, stdin scripts, no files written) and comparing outputs against this spec — results noted where relevant.

---

## 0. Constants, quantization, and where the new regions sit

`shengji_bot/engine/features.pxd:6-26`:

| Constant | Value | Source line |
|---|---|---|
| `ONE` | 100 (byte value meaning 1.0) | pxd:7 |
| `SLOTS` | 58 | pxd:8 |
| `MEMORY` | 5 | pxd:9 |
| `PLAY_STATE_3 / PLAY_ACTION_3 / SETUP_DIM_3` | 1352 / 204 / 433 | pxd:13-15 |
| `PLAY_STATE_4` | 1352 + 16 + 2·58 = **1484** | pxd:16 |
| `PLAY_ACTION_4` | 204 + 58 = **262** | pxd:17 |
| `SETUP_DIM_4` | 433 + 24 + 58 = **515** | pxd:18 |
| `TABLE` | 56 | pxd:19 |
| `FAR` | 16 | pxd:20 |
| `NEAR` | 8 | pxd:24 |
| `PLAY_STATE` | 1484 + 56 + 16 + 3·58 = **1730** | pxd:21 |
| `PLAY_ACTION` | 262 + 8 = **270** | pxd:22 |
| `SETUP_DIM` | 515 + 56 + 8 + 2·58 = **695** | pxd:23 |
| `HOLDERS / BELIEF` | 6 / 348 | pxd:25-26 |

From `rules.pxd:4-11`: `NCARD=54, SMALL_JOKER=52, BIG_JOKER=53, TRUMP=4, NES=5, RAINBOW=5, MAXD=16, MAXN=16`. Phase constants `game.pxd:8-14`: `DRAW=0, BURY=1, CALL=2, PLAY=3, DONE=4, STEAL=5`.

**Scalar helpers** (`features.pyx:54-61`), used everywhere below:
```
_q(num, den) = clamp( trunc( (num*100 + floor(den/2)) / den ), 0, 250 )   // features.pyx:54-57
_flag(b)     = 100 if b else 0                                            // features.pyx:60-61
ONE // 8     = 12   (integer division; used in the FAR block)
```
C integer division truncates toward zero; since any negative result clamps to 0, TS `Math.trunc` is safe. `den` is always positive here. Every encoder starts with `memset(x, 0, DIM)` (`features.pyx:225, 425, 583, 607, 626`) — **all unwritten bytes are 0**; in TS, `fill(0)` first.

**Network input layout** (for the porter's concatenation): play net input = `play_state(1730) ‖ play_action(270)` = 2000 (`agent.pyx:103` `PLAY_DIM`, `model.py:19` `PARTS`, `agent.pyx:297-303`); setup net input = 695 (`agent.pyx:338`); belief net input = play_state. `model.py:34-58` (`add_inputs`/`added_inputs` with `OLD_DIMS`, `features.pyx:643-649`) confirms old formats occupy the **prefix** of each part and that "what format 5 added" = exactly the `_4 → end` regions specified here.

**Where the new regions sit inside `encode_state`** (pointer walk of `features.pyx:218-407`; the 0..1351 prefix is the already-ported format-3 region, block sizes unchanged from OLD):

| Bytes | Block | Source |
|---|---|---|
| 0–173 | tier-1 `_thermo` own hand (3·SLOTS) | :232 |
| 174–289 | trick planes (2·SLOTS) | :233-237 |
| 290–320 | rank/table one-hots, 31 B | :238-253 |
| 321–339 | trick-in-progress, 19 B | :254-277 |
| 340–350 | suit counts, 11 B | :278-286 |
| 351–378 | seats, 28 B | :287-291 |
| 379–439 | friends calls, SLOTS+3 | :292-302 |
| 440–453 | tier-2 score, 14 B | :305-330 |
| 454–546 | tier-3 voids (454–488) + kitty (489–546, only if `seat==R.burier`) | :332-341 |
| 547–771 | tier-4 counting | :343-368 |
| 772–1351 | **tier-5 MEMORY block** (see §4) | :370-379 |
| 1352–1483 | format-4 block (see §7) | :381-385 |
| **1484–1729** | **format-5 region (this spec §1)** | :387-407 |

---

## 1. `encode_state`: region `x+1484 … x+1729` (246 bytes = TABLE 56 + FAR 16 + 3·SLOTS 174)

Written at `features.pyx:387-407`. Pointer mechanics: `last = x + PLAY_STATE_3` is set at `:224`; at `:388` `last += (PLAY_STATE_4 − PLAY_STATE_3)` (=132) so `last = x+1484`; `:390` `last += TABLE` → `x+1540`; `:402` `last += FAR` → `x+1556`.

### 1a. TABLE block — `x[1484..1539]` (56 bytes), "features about the table and its rules"

Written by `_table(R, seat, last)` (`features.pyx:143-200`, called at `:389`) with `last = x+1484`, **plus bytes 42–43 written directly by `encode_state`'s trick block** (`:268-276`) while `last` still equals `x+1352`: `last[PLAY_STATE_4−PLAY_STATE_3+42]` = `x[1352+132+42]` = **`x[1526]`**, and `+43` → **`x[1527]`**.

`named = H.friends if H.friends else friends(R.n)` (`:146`); `friends(n) = n//2 − 1` (`game.pyx:60-61`); `usual = 20 * R.d` (`:146`). `H = &R.H` (`:145`). All offsets below are **TABLE-relative**; absolute = 1484 + offset (state) or 515 + offset (setup, §3).

| # | Abs (state) | Condition (else byte stays 0) | Exact computation | Source |
|---|---|---|---|---|
| 0 | 1484 | `R.n > 8` | `ONE` | :147-148 |
| 1 | 1485 | `R.n > 8` | `_q(R.n − 8, 4)` | :149 |
| 2 | 1486 | **always written** | `_flag(R.d == 1)` | :150 |
| 3 | 1487 | `R.d > 4` | `ONE` | :151-152 |
| 4 | 1488 | `R.d > 4` | `_q(R.d − 4, 4)` | :153 |
| 5 | 1489 | `R.ff && named > 3` | `_q(named − 3, 4)` | :154-155 |
| 6 | 1490 | **always written** | `_flag(R.ksize == 0)` | :156 |
| 7 | 1491 | `R.ksize > 20` | `_q(R.ksize − 20, 10)` | :157-158 |
| 8–11 | 1492–1495 | `H.P.protect != 0` | `x[7 + protect] = ONE` → protect 1,2,3,4 lands on bytes 8,9,10,11 | :159-160 |
| 12–13 | 1496–1497 | `H.P.throw_win != 0` | `x[11 + throw_win] = ONE` → throw_win 1,2 lands on 12,13 | :161-162 |
| 14 | 1498 | `H.P.width != 0` | `_q(H.P.width, 2)` | :163-164 |
| 15 | 1499 | `H.P.width != 0` | `_flag(H.P.width < 0)` | :165 |
| 16 | 1500 | `H.P.length != 0` | `_q(H.P.length, 2)` | :166-167 |
| 17 | 1501 | `H.P.length != 0` | `_flag(H.P.length < 0)` | :168 |
| 18–19 | 1502–1503 | `H.P.bombs != 0` | `x[17 + bombs] = ONE` → bombs 1,2 lands on 18,19 | :169-170 |
| 20 | 1504 | `H.P.rainbow != 0` | `ONE` | :171-172 |
| 21 | 1505 | `H.P.rainbow != 0` | `_q(H.P.rainbow − 4, 4)` | :173 |
| 22 | 1506 | `H.jacks` | `ONE` | :174-175 |
| 23 | 1507 | `H.jacks` | `_flag(R.rank == 9)` | :176 |
| 24 | 1508 | `H.steal` | `ONE` | :177-178 |
| 25 | 1509 | `H.steal` | `_flag(R.burier != R.landlord)` | :179 |
| 26 | 1510 | `H.steal` | `_flag(R.burier == seat && seat != R.landlord)` | :180 |
| 27 | 1511 | `H.steal` | `_flag(R.burier != R.landlord && !R.ff && (R.burier − R.landlord) % 2 == 0)` | :181 |
| 28 | 1512 | `R.S.step != usual` | `_q(R.S.step − usual, usual)` (negative → clamps to 0) | :182-183 |
| 29 | 1513 | `R.S.step != usual` | `_q(usual − R.S.step, usual)` | :184 |
| 30 | 1514 | `R.S.step != usual` | `_q(R.S.need, max(1, R.total))` | :185 |
| 31 | 1515 | `H.turnover != 0` | `_q(H.turnover, 2)` | :186-187 |
| 32 | 1516 | `H.turnover != 0` | `_flag(H.turnover < 0)` | :188 |
| 33 | 1517 | `H.deadzone != 0` | `_q(H.deadzone, 2)` | :189-190 |
| 34 | 1518 | `H.deadzone != 0` | `_flag(H.deadzone < 0)` | :191 |
| 35 | 1519 | **always written** | `_flag(R.S.even)` | :192 |
| 36 | 1520 | `R.copies[52] < R.d \|\| R.copies[53] < R.d` | `_q(R.copies[SMALL_JOKER], R.d)` | :193-194 |
| 37 | 1521 | same condition | `_q(R.copies[BIG_JOKER], R.d)` | :195 |
| 38 | 1522 | same condition | `ONE` | :196 |
| 39 | 1523 | `H.lowest[0] \|\| H.lowest[1]` | `ONE` | :197-198 |
| 40 | 1524 | same condition | `_q(NCARD*R.d − R.ncards, NCARD)` = `_q(54*d − ncards, 54)` | :199 |
| 41 | 1525 | same condition | `_q(100*R.d − R.total, 100)` | :200 |
| 42 | 1526 | `R.played > 0 && R.lead.suit == RAINBOW` | `ONE` (rainbow lead in progress) | :268-269 |
| 43 | 1527 | `R.played > 0 && T.P.bombs && R.win.nu==1 && R.win.u[0].len==1 && R.win.u[0].w >= 4` | `ONE` (current winner is a 4+-wide single unit, e.g. a bomb — **also fires after a rainbow lead whose winning unit has w≥4; there is no suit check**, verified empirically) | :275-276 |
| 44–55 | 1528–1539 | never written | **always 0** | — |

**How each rule/field is read** (item 4 of the task):
- `House` struct: `game.pxd:32-42`; `Policy P` (trick rules) at `game.pxd:37`, defined `rules.pxd:19-24` (`protect, throw_win, width, length, bombs, rainbow`; `PROTECT_LONGER=1, PROTECT_TRACTORS=2, PROTECT_BOTH=3, PROTECT_ALL=4` at `rules.pxd:28-31`). `Trump.P` is a **copy** of `House.P` made by `trump_init` (`rules.pyx:40-44`); `R.T` is always initialized with `&R.H.P` (`game.pyx:282, 405, 837, 966`; `features.pyx:585`), so `T.P == H.P` always.
- Populate path: `house.py` `HouseRules` dataclass (`:44-73`) → `row()` 30 numbers (`:96-110`; `kitty`: 0 = usual, else size+1; choice fields = index into `CHOICES` `house.py:14-33`; numeric fields = value − default) → `read_house` (`game.pyx:726-773`): `row[0]→friends, row[1]→kitty, row[2:8]→power,throw_penalty,bonus,uncapped,single_join,first_bidder, row[8:13]→bidding,joker_bids,reinforce,kitty_bid,friend_cards, row[13:19]→P.protect,P.throw_win,P.width,P.length,P.bombs,P.rainbow, row[19:26]→jacks,steal,step,step_extra,turnover,deadzone,even, row[26:30]→lowest[0],lowest[1],no_small,no_big`. `width = tractor_width − 2`, `length = tractor_length − 2` (`house.py:131-137` `trick_rules`), `rainbow` raw (4..64, 0 = off).
- `Scale S` (`game.pxd:46-50`) is derived in `_make_deck` (`game.pyx:71-139`, key lines `:100-104`): `S.step = d*(20 + H.step) + H.step_extra`; `S.need = S.step*(2 + H.turnover)`; `S.free = S.need + S.step*(1 + H.deadzone)`; `S.even = H.even`. `R.total = Σ copies[c]*card_points(c)` (`game.pyx:96-97`; `card_points` `rules.pxd:120-127`: 5 for rank 3, 10 for ranks 8 and 11, else 0). `R.copies[c]` starts at `d` and is reduced by `lowest` (4-bit nibble per deck in `H.lowest[0..1]`, `game.pyx:79-85`), `no_small/no_big` (`:86-87`), and kitty-evening removal (`:110-127`); `R.ncards = Σ copies`; `R.ksize`: usual size if `H.kitty==0` (`:99-104`) else `H.kitty − 1` (`:105+`).
- Round fields used: `game.pxd:54-93` (`n, d, ff, phase, rank, landlord, burier, ncards, ksize, total, copies, S, T, hand, kitty, by, known, voids, nopair, team`).

**Empirical check:** on a 10-player/6-deck table with `friends=4, kitty=25, power, throw_penalty, bonus, uncapped, single_join, first_bidder, bidding="suit", joker_bids="all", reinforce="overturn", kitty_bid="rank", friend_cards="any", protect="all", throw_win="longest", tractor_width=3, tractor_length=4, bombs="any", rainbow=5, jacks, step=5, step_extra=5, turnover=3, deadzone=2, even_steps, lowest=(1,)×6, no_small=1, no_big=2`, the engine produced exactly the hand-computed values: 1484=100, 1485=50, 1487=100, 1488=50, 1489=25, 1491=50, 1495=100, 1497=100, 1498=50, 1500=100, 1502=100, 1504=100, 1505=25, 1506=100, 1507=100, 1513=71, 1514=18, 1515=50, 1517=50, 1519=100, 1520=83, 1521=67, 1522=100, 1523=100, 1524=54 — every byte matches the table above (e.g. 1513=`_q(120−35,120)`=71, 1514=`_q(105,600)`=18, 1520=`_q(5,6)`=83, 1524=`_q(29,54)`=54). Steal test (landlord 0, thief 2): seat 0 → 1508,1509,1511 = 100; seat 2 → 1508,1509,1510,1511 = 100; seat 3 → 1508,1509,1511 = 100 — exactly bytes 24–27 as specified.

### 1b. FAR block — `x[1540..1555]` (16 bytes), "players further than seven seats away"

`features.pyx:390-401`. **Entire block is written only if `R.n > NEAR` (8)** (`:391`); otherwise all 16 bytes stay 0. Loop `for k in range(NEAR, R.n)` (`:392`), `s = (seat + k) % R.n`, `i = _relation(R, seat, s)` (`:393-394`; `_relation` `:209-216`: returns 0 if `s==me`, 2 if `team[me]<0 || team[s]<0`, else `team[s]!=team[me]` → 1 = opponent, 0 = teammate):

| # | Abs | Computation | Source |
|---|---|---|---|
| 0,1,2 | 1540–1542 | `last[i] = _q(k − NEAR + 1, 4)` = `_q(k−7, 4)` — **overwritten each iteration**, so the final value is for the **largest k** having relation `i` (k−7 ranges 1..8) | :395 |
| 3 | 1543 | `last[3] = max(last[3], _flag(s == R.landlord))` → `ONE` iff **any** far seat is the landlord | :396 |
| 4–8 | 1544–1548 | for `es` in 0..4: if `tier >= 3 && R.voids[s][es]` then `last[4 + V.suit[es]] += ONE//8` (**+= 12, accumulates** over far seats and over effective suits sharing a column) | :397-399 |
| 9–13 | 1549–1553 | same with `tier >= 4 && R.nopair[s][es]` → `last[9 + V.suit[es]] += 12` | :400-401 |
| 14,15 | 1554–1555 | never written → **always 0** | — |

`V.suit` mapping (from `_make_view`, `features.pyx:64-93`): `V.suit[TRUMP=4] = 0`; for plain suits `s` in 0..3, `V.suit[s] = col[s] + (1 if T.suit < 0 else 0)`, where `col[]` ranks suits by own-hand length descending (trump suit forced first via `len=1000`). With a trump suit, the trump plain suit and effective suit TRUMP **share column 0** (contributions add); without trump (no-trump rank 13), plain suits occupy columns 1..4 and column 0 is the joker-only TRUMP suit.

**Empirical check:** viewer seat 1 at n=10 (far seats 9 and 0): tier 1/2 → `{1541:50, 1543:100}`; tier 3 → adds `{1544:12, 1545:12, 1546:12}`; tier 4/5 → adds `{1549:12, 1550:12, 1551:12}`. Confirms the +12 accumulation, the tier≥3 / tier≥4 gates, the landlord max-flag (seat 0 = landlord is far from seat 1), and the last-wins relation distance (`_q(9−7,4)`=50).

### 1c. 3·SLOTS tail — `x[1556..1729]` (174 bytes)

`features.pyx:402-407` (`last = x+1556` after `:402`):

| Slice | Abs | Condition | Computation | Source |
|---|---|---|---|---|
| `_beyond` own hand | 1556–1613 | `R.d > 4` (**:no tier gate**) | for each card `c` with `R.hand[seat][c] > 4`: `x[1556 + V.slot[c]] = _q(count − 4, 4)` | :403-404, helper `:125-130` |
| `_beyond` unseen | 1614–1671 | `R.d > 4 && tier >= 4` | for each `c` with `C.unseen[c] > 4`: `x[1614 + V.slot[c]] = _q(unseen − 4, 4)` | :405-406 |
| `_missing` | 1672–1729 | **no tier gate**; helper returns early (all zero) if `R.ncards == NCARD*R.d` | for each `c` with `R.copies[c] < R.d`: `x[1672 + V.slot[c]] = _q(R.d − R.copies[c], R.d)` | :407, helper `:133-140` |

`C.unseen` comes from `unseen_cards` (`moves.pyx:72-86`): `out[c] = R.copies[c] − R.hand[seat][c]`; `tier>=4`: `−= R.seen[c]`; `tier>=3 && seat==R.burier`: `−= R.kitty[c]`; `tier<4`: also subtract cards currently on the table. (uint8 arithmetic; non-negative in practice.)

**Empirical check:** 6-deck table, seat 0 holding 5×card 7 and 6×card 8 → own `_beyond` gave `{1576:25, 1577:50}` = `1556+V.slot[7/8]` with `_q(1,4)`/`_q(2,4)`; full decks → `_missing` all zero; deck with `lowest/no_small/no_big` removals → `_missing` fired with values 100 (`_q(6,6)`), 17 (`_q(1,6)`), 33 (`_q(2,6)`) at the expected `V.slot` offsets; tier 1 and 3 show **no** bytes in 1614–1671 (tier≥4 gate confirmed).

### 1d. Tier dependence of the state region (summary)

- TABLE bytes 0–41, 44–55: **no tier gate** (tier-1 information). Bytes 42–43 additionally require `R.played > 0`.
- FAR: block exists only if `n > 8`; bytes 0–3 no tier gate; bytes 4–8 need `tier>=3`; bytes 9–13 need `tier>=4`.
- Tail: `_beyond` own needs `d>4` only; `_beyond` unseen needs `d>4 && tier>=4`; `_missing` no tier gate.
- At a default 4–8-player, 2–4-deck, default-rules table **all 246 bytes are 0** (verified: `state_features(...)[1484:1730]` all zero) — this is exactly the pxd comment (`features.pxd:10-12`), see §6.

---

## 2. `encode_play`: region `x+262 … x+269` (8 bytes)

`extra = x + PLAY_ACTION_4` (`features.pyx:419`); zeroed by `memset` (`:425`); written at `:481-494`. Layout of the whole vector: `_thermo` 0–173 (`:435`), suit-used 174–183, scalars 184–191, lead branch 192–197 / follow branch 198–203 (`:437-480`), **format-4 `_fourth` block at 204–261** (`:436`: for each `c` with play-count `counts[c] > 3`, `x[204 + V.slot[c]] = ONE`; not tier-gated), then the format-5 `extra` block:

| # | Abs | Condition | Computation | Source |
|---|---|---|---|---|
| 0 | 262 | `T.P.bombs && is_bomb(T, p)` | `ONE` | :482-483 |
| 1 | 263 | (same `if` as #0) | `_flag(R.played > 0 && win)`; `win` is initialized `False` (`:423`) and set only in the follow branch (`:471`) → 0 on a lead | :484 |
| 2 | 264 | **always evaluated** | `_flag(R.played == 0 && f.suit == RAINBOW)` — `f` is computed only when `R.played==0` (`:458-459`), and the `&&` short-circuits, so `f.suit` is read only on a lead | :485 |
| 3 | 265 | `R.d > 4` | `max` over cards `c` with `counts[c] > 4` of `_q(counts[c] − 4, 4)` (`counts` = per-card counts of the play, `:428-430`); stays 0 if none | :486-489 |
| 4 | 266 | `R.d > 4 && p.n > 12` | `_q(p.n − 12, 12)` | :490-491 |
| 5 | 267 | `R.H.jacks && R.rank == 9 && p.n == 1 && p.c[0] < 52 && p.c[0] % 13 == 9` | `ONE` | :492-493 |
| 6 | 268 | same condition as #5 | `_flag(R.hn[seat] == 1)` | :494 |
| 7 | 269 | never written | **always 0** | — |

Helper semantics: `is_bomb` (`rules.pyx:692-700`): `T.P.bombs != 0 && p.n >= 4 && all p.c[i] == p.c[0]`. `f.suit == RAINBOW` (5) arises from `format_from_play` (`rules.pyx:292-304`) when the lead spans multiple effective suits and `_rainbow_format` (`rules.pyx:257-290`) succeeds: no jokers, and every rank present must appear in **≥4 distinct effective suits** (bit count over `es` 0..4) with `count[r] >= T.P.rainbow`; then `f.suit=RAINBOW`, one unit per rank (`w=count[r], len=1`).

**Also changed inside the old region (porter must update):** `safe` at `:463` is now `((f.suit != RAINBOW && C.free_suit[f.suit]) || _holds_up(T, C.unseen, &f))` with `_holds_up = beatable(T, unseen, f) < 0` (`:410-413`; `beatable` `rules.pyx:1092-1114` — first unit of `f` the unseen cards can beat in `f.suit`, or −1; rainbow case compares per-rank counts against higher ranks); OLD used a `unit_beatable` loop. `x[19]` (`:480`) is now `_flag(_holds_up(T, C.unseen, &out))` when `win`.

**Empirical check:** bomb lead `[5,5,5,5]` (bombs="any") → `extra[0]`=100 at 262, `extra[1]`=0; after the lead, state byte 1527=100. Rainbow lead `[5,18,31,44]` (rainbow=4) → `extra[2]`=100 at 264; after the lead, state 1526=100 (and 1527=100 too, since the rainbow winner has `w=4,len=1`). Single jack at rank 9 with jacks rule → `extra[5]`=100 at 267, `extra[6]`=0 (hn=52). 5×/6× identical play at d=6 → `extra[3]`=25/50 at 265 and `_fourth` byte at `204+V.slot[c]`=100. Byte 269 never nonzero in any run.

---

## 3. Setup encoders: region `x+515 … x+694` (180 bytes = TABLE 56 + 8 + 2·SLOTS 116)

All three encoders (`encode_bid` `:577-600`, `encode_bury` `:603-620`, `encode_call` `:623-638`) `memset(x,0,SETUP_DIM)` and call `_encode_setup(R, seat, T, V, x)` (`:516-575`), which writes the **tail blocks first** (`:520-539`) and the head (0–233) after (`:540-574`). Setup encoders take **no tier parameter** — nothing in the setup vector is tier-gated.

**Format-4 block `x[433..514]`** (for completeness; `last = x + SETUP_DIM_3` at `:520`):
- `_house(R, last)` → **433–442** (`:521`; same 10 bytes as state's 1352–1361, helper `:110-122`: `x[0]=_q(named,2) if R.ff else 0`, `x[1]=_q(R.ksize,10)`, `x[2..7]=flags(power, throw_penalty, bonus&&ff, uncapped, single_join&&ff, friend_cards==1&&ff)`, `x[8]=flag(rank==13)`, `x[9]=flag(first_bidder)`).
- `last[10..19]` → **443–452** (`:522-531`): `_flag(bidding==1)`, `_flag(bidding==2)`, `_flag(joker_bids==1)`, `==2`, `==3`, `_flag(reinforce==1)`, `==2`, `_flag(kitty_bid==1)`, `_flag(friend_cards==2 && R.ff)`, `_flag(friend_cards==3 && R.ff)`.
- `last[20..23]` → **453–456**: never written → always 0.
- `_fourth(V, R.hand[seat], last+24)` → **457–514** (`:532`): for `c` with `hand[seat][c] > 3`: `x[457 + V.slot[c]] = ONE`.

**Format-5 region `x[515..694]`** (`:533` advances `last` by `SETUP_DIM_4−SETUP_DIM_3` = 82 → `last = x+515`):

| Slice | Abs | Written by | Computation | Source |
|---|---|---|---|---|
| TABLE block | 515–570 | `_table(R, seat, last)` | **identical 56-byte block as §1a** (bytes 0–41 at 515–556… i.e. TABLE-relative 0–41 at 515–556; bytes 42–55 at 557–570 are **never written in setup → always 0**; the rainbow/bomb flags 42/43 are state-only) | :534, helper `:143-200` |
| phase flag | 571 | all three (via `_encode_setup`) | `_flag(R.phase == STEAL)` (STEAL=5) — only `encode_bid` can see STEAL (called from `play_round` in DRAW or STEAL, `agent.pyx:703-704`, `:372`) | :535 |
| phase flag | 572 | all three | `_flag(R.phase == BURY && seat != R.landlord)` (BURY=1) — in `encode_bury` `seat = s = R.burier` (`:605`), so this is 1 **only after a steal** (burier≠landlord); in `encode_bid` phase is DRAW/STEAL → 0; in `encode_call` phase is CALL → 0 | :536 |
| call skip | 573 | **`encode_call` only** | `if skip > 3: x[SETUP_DIM_4 + TABLE + 2] = _q(skip − 3, 4)`; `skip` is bounded `0 <= skip < R.d` by `call_ok` (`game.pyx:434-436`), so skip>3 requires **d ≥ 5** | :629-630 |
| unused | 574–578 | never written | **always 0** (5 bytes) | — |
| `_beyond` own | 579–636 | `_encode_setup` | `if R.d > 4`: for `c` with `hand[seat][c] > 4`: `x[579 + V.slot[c]] = _q(count−4, 4)` (`last + TABLE + 8`) | :537-538 |
| `_missing` | 637–694 | `_encode_setup` | same helper as state's 1672–1729, based at `last + TABLE + 8 + SLOTS` = 637; early-returns all-zero if `R.ncards == 54*R.d` | :539 |

**Per-encoder seat/view/phase differences** (affect the TABLE block's `seat`-dependent bytes 26–27 and the View):
- `encode_bid` (`:577-600`): `seat` = bidder (`R.turn` at call site `agent.pyx:372`); `top = b if b.count else &R.bid` (`:581`); trump recomputed as `trump_init(&T, bid_rank(R, top.seat if top.seat>=0 else seat), -1 if top.seat<0 || top.card>=52 else top.card//13, &R.H.P)` (`:584-585`) — **changed from OLD** (OLD used `R.rank` and no Policy); `bid_rank` (`game.pyx:186-188`) = `R.ranks[seat] if R.open_seat else R.rank`. Own head block at 234–243 (`:588-600`).
- `encode_bury` (`:603-620`): `s = R.burier` (`:605`) — **changed from OLD** (was `R.landlord`); View from `R.T` and `hand[s]`; phase = BURY. Head: card one-hot 244–301, kitty `_q(R.kitty[c],2)` at 302–359, scalars 360–365 (`:610-620`).
- `encode_call` (`:623-638`): `s = R.landlord` (`:625`); phase = CALL. Head base 366 (`:631`): card one-hot 366–423; skip one-hot `x[SLOTS+skip]` at 424–427 **only if `skip < 4`** (`:633-634`, changed from OLD which wrote unconditionally); `x[SLOTS+4]=_q(hand[s][card],2)` at 428; `x[SLOTS+5]=_flag(hand>skip)` at 429; `x[SLOTS+6+i]=_flag(R.fcard[i]==card)` at 430–432 for `i < min(R.called, 3)` (`:637-638`, changed from OLD `range(R.called)`). Head ends exactly at 432 = `SETUP_DIM_3−1`.
- `_encode_setup` head also gained the guards `if R.n <= NEAR` (`:544-545`) and `if 2 <= R.d <= 4` (`:546-547`) on the n/d one-hots — same guards as `encode_state` `:240-243` (OLD wrote them unguarded, which for n>8/d>4 spilled into adjacent bytes; the information now lives in TABLE bytes 0–4).

**Empirical check (via `run_rounds` setup tapes, `agent.pyx:769+`, real `encode_bid/bury/call` outputs):** default 4p/2d — 45/45 vectors have **zero** in `[443:695]`, only byte 434=80 (`_q(8,10)`); big 10p/6d house — TABLE bytes at 515–555 match §1a values exactly (515=100, 516=50, 518=100, 519=50, 520=25, 522=50, 526=100, 528=100, 529=50, 531=100, 533=100, 535=100, 536=25, 537=100, 538=100, 544=71, 545=18, 546=50, 548=50, 550=100, 551=83, 552=67, 553=100, 554=100, 555=54), `[557:571]`, `[574:579]`, `[453:457]` zero in 96/96 vectors, `_missing` fires at 637–694 (last byte 694 = `SETUP_DIM−1` ✓), byte 573 lit with exactly `{25, 50}` (= `_q(1,4)`, `_q(2,4)` for skip 4, 5 at d=6); steal house — byte 571 lit in 11 STEAL-phase bid vectors, byte 572 lit in 6 post-steal bury vectors, with TABLE byte 24 (abs 539) = 100.

---

## 4. NEAR/FAR seat summarisation and the tier-5 MEMORY block (item 4)

- **Individually encoded seats:** in the format-3 region, per-seat loops now run `k in 1 .. min(R.n, NEAR)−1` — i.e. only the **next 7 seats** (`k=1..7`) are encoded one by one: tier-1 seat relations/landlord (`:287-290`), tier-3 voids (`:334-337`), tier-4 nopair (`:347-350`). The n one-hot `x[14+n−4]` is guarded by `R.n <= NEAR` (`:240-241`) and the d one-hot `x[19+d−2]` by `2 <= R.d <= 4` (`:242-243`).
- **Summarised seats:** seats `k >= 8` (only possible when `n > 8`) are **never** encoded individually; they appear only in the FAR block (§1b): relation-distance bytes 0–2 (last-wins), landlord flag byte 3 (max), void columns 4–8 (`tier>=3`, +=12 each), nopair columns 9–13 (`tier>=4`, +=12 each), bytes 14–15 always 0.
- **Tier-5 `MEMORY=5` per-player card memory does NOT live in the format-5 region.** It is the last block of the format-3 region, **`x[772..1351]`** (`features.pyx:370-379`, gate `tier >= 5`): for `k in 1 .. min(R.n, MEMORY+1)−1` (up to 5 next players), `s=(seat+k)%n`, consuming `2*SLOTS=116` bytes per k: `x[V.slot[i]] = _q(R.by[s][i], 2)` if `R.by[s][i]` (who played each card) and `x[SLOTS + V.slot[i]] = _q(R.known[s][i], 2)` if `R.known[s][i]` (shown but still held), then `x += 2*SLOTS`. For `n >= 6` this exactly fills 772–1351 (5×116 = 580, ending at 1352 = `PLAY_STATE_3`); for `n < 6` the unused remainder stays 0. Corroborated by `tests/test_agent.py` (`new = slice(772, 1352)`, tier-4 must be zero there) and empirically (mid-game: tier 4 → 0 nonzero bytes, tier 5 → 109).
- Related format-5 changes adjacent to it: tier-3 kitty visibility is now `if seat == R.burier` (`:338`, was `landlord`) — kitty block at `x[489..546]`; `unseen_cards` subtracts the kitty only for `seat == R.burier` at `tier>=3` (`moves.pyx:78-79`); and the **belief target** `encode_holders` (`:497-513`, not a network input) now writes `max(0, R.hand[s][c] − R.known[s][c])` and gives the kitty slot (`HOLDERS−1`) only when `seat != R.burier` (`:508-512`).

---

## 5. Helpers called by these regions — semantics

| Helper | Location | Semantics |
|---|---|---|
| `_q`, `_flag` | `features.pyx:54-61` | see §0 |
| `_make_view(T, hand, V)` | `features.pyx:64-93` | `len[s]` = own-hand count of suit `s` excluding `T.rank` (trump suit forced to 1000); `col[]` = suits sorted by `len` descending (stable); for `c<52`: `V.slot[c] = 52+col[c//13]` if `c%13==T.rank` else `col[c//13]*13 + c%13`; `V.slot[52]=56`, `V.slot[53]=57`; `V.suit[4]=0`, `V.suit[s]=col[s]+(T.suit<0 ? 1 : 0)`. Slots 0–51 = non-rank cards in 4 columns of 13 (trump column first, then plain suits longest-first), 52–55 = the four rank cards in column order, 56/57 = jokers |
| `_thermo` | `:95-100` | for `k < min(planes, counts[c])`: `x[k*SLOTS + V.slot[c]] = ONE` |
| `_fourth` | `:103-107` | for `counts[c] > 3`: `x[V.slot[c]] = ONE` |
| `_house` | `:110-122` | 10 bytes, see §3 |
| `_beyond` | `:125-130` | for `counts[c] > 4`: `x[V.slot[c]] = _q(counts[c]−4, 4)` |
| `_missing` | `:133-140` | early return if `R.ncards == 54*R.d`; else for `R.copies[c] < R.d`: `x[V.slot[c]] = _q(R.d − R.copies[c], R.d)` |
| `_table` | `:143-200` | the 56-byte TABLE block, §1a |
| `_relation` | `:209-216` | 0 self/teammate, 1 opponent, 2 unknown (team −1) |
| `unseen_cards` | `moves.pyx:72-86` | see §1c |
| `others_void` | `moves.pyx:88-98` | `tier<3` → false; else true iff every `s != seat` has `R.voids[s][es]`; feeds `C.free_suit` (`features.pyx:228-229`) used by `encode_play` `safe` (`:463`) |
| `friends(n)` | `game.pyx:60-61` | `n//2 − 1` |
| `bid_rank` | `game.pyx:186-188` | `R.ranks[seat] if R.open_seat else R.rank` |
| `attack_points` | `game.pyx:461-469` | Σ `team==0 → pts−fines`, `team==1 → fines` (used in tier-2 block `:317`, whose quantization also changed in format 5: by `need = R.S.need` `:222,318-321`, level lines `:322-329`) |
| `trump_init` | `rules.pyx:40-88` | copies `Policy` into `T.P`; `es[c]`: rank cards → TRUMP, trump-suit cards → TRUMP, else own suit, jokers → TRUMP; `pos[c]`: rank cards 0 (no-trump) or 13 (trump suit) / 12 (other suits), others `r − (r>rank)`, jokers 1,2 (no-trump) or 14,15; builds per-suit `order/idx/n/opos/succ`. No-trump = `rank 13, suit −1`: all 52 cards keep `es=s, pos=r`; TRUMP suit holds only the 2 jokers |
| `format_from_play` / `_rainbow_format` / `decompose` | `rules.pyx:292-304 / 257-290 / 214-255` | see §2 |
| `is_bomb` | `rules.pyx:692-700` | see §2 |
| `beatable` / `unit_beatable` | `rules.pyx:1092-1114 / 1075-1090` | first unit of format `f` beatable by holding `cards` in `f.suit`, else −1; `_holds_up` = `< 0` (`features.pyx:410-413`) |
| `beats` / `set_winner` / `_rainbow_ranks` | `rules.pyx:974+ / 966-972 / 929-965` | trick winning; after a rainbow lead `win.u[i].c[0]` is a **rank 0..12** (not a card id) — this is why state byte `x[339]` uses raw `R.win.u[0].c[0]` in the rainbow branch (`:270`) vs `T.pos[...]` otherwise (`:274`) |
| `card_points`, `suit_counts` | `rules.pxd:120-133` | 5/10/0 point values; per-effective-suit counts into `cnt[]` |
| Call sites | `agent.pyx:296,302` (state/play, seat `R.turn`), `:372` (bid, DRAW/STEAL), `:385` (bury, BURY), `:431` (call, CALL), `:326` (holders) | which encoder runs in which phase |

---

## 6. The pxd comment, made exact

`"What format 5 added is zero at 4-8 players with 2-4 decks unless one of the rules that came with it is in use"` (`features.pxd:10-12`). At `4 ≤ n ≤ 8`, `2 ≤ d ≤ 4`, per-slice nonzero conditions are: TABLE 0–1 need `n>8`; byte 2 needs `d==1`; bytes 3–4 need `d>4`; byte 5 needs `ff && named>3` (with `friends(n)=n//2−1 ≤ 3` for `n≤8`, this needs the `friends≥4` house rule); byte 6 needs `ksize==0`; byte 7 needs `ksize>20`; bytes 8–21 need `protect/throw_win/tractor_width/tractor_length/bombs/rainbow` rules; 22–23 need `jacks`; 24–27 need `steal`; 28–30 need `S.step ≠ 20*d` (`step`/`step_extra` rules); 31–34 need non-default `turnover`/`deadzone`; 35 needs `even_steps`; 36–38 need `no_small/no_big`; 39–41 need `lowest`; 42–43 need a rainbow lead / 4+-wide winning unit in progress; 44–55 always 0. FAR needs `n>8` (whole block 0). Tail `_beyond` needs `d>4`; `_missing` needs `ncards ≠ 54*d` (card-removal rules). Play `extra`: 0–1 need `bombs`, 2 needs a rainbow lead, 3–4 need `d>4`, 5–6 need `jacks` at rank 9. Setup: 571 needs STEAL phase (steal rule), 572 needs a stolen kitty, 573 needs `skip>3` ⇒ `d≥5`, 579–636 need `d>4`, 637–694 need removed cards. **Verified empirically: at default 4p/2d the entire format-5 addition is zero in all three parts.** Note the comment covers only the `_4→end` block — the format-4 block (`_3→_4`) is *not* zero at default tables (e.g. `_house` byte 1 = `_q(ksize,10)` = 80 at ksize 8, at state 1353 / setup 434), consistent with `model.py:54-58` `added_inputs` using `OLD_DIMS[FORMAT−1] = OLD_DIMS[4]`, and with `Model._as_saved` (`model.py:120-133`) being able to down-save models whose format-5 weights are all zero.

---

## 7. Porter gotchas (byte-exactness checklist)

1. `fill(0)` the whole vector first; unwritten bytes are 0. Permanent-zero bytes you must still allocate: state 1362–1367, 1528–1539, 1554–1555; play 269; setup 453–456, 557–570, 574–578.
2. `_q` clamps to [0,250]; negative numerators → 0. `ONE//8` = **12** (integer), used with `+=` in FAR.
3. FAR bytes 0–2 are **overwrite** (last k wins); bytes 3–13 are **max/accumulate**.
4. State TABLE bytes 42–43 (abs **1526/1527**) are written from the trick block via `last` while `last == x+1352` (`last[132+42]`, `last[132+43]`, `features.pyx:269,276`) — do not look for them inside `_table`. In setup, TABLE bytes 42–55 are always 0.
5. `encode_play`: initialize `win=false` (`:423`); compute `f` only when `R.played==0` and guard `extra[2]` with `R.played==0` first (`:485`); `extra[1]` reads `win` only under the bombs `if`.
6. C `%` on negatives truncates toward zero — JS `%` matches (e.g. `(burier−landlord)%2` at `:181`, `:595`).
7. Add the NEW guards on the old-region one-hots (`n<=NEAR`, `2<=d<=4`: `:240-243`, `:544-547`) if your format-3 port has the OLD unguarded writes.
8. Tier gates: state `_fourth` unseen (1426–1483) and `_beyond` unseen (1614–1671) need `tier>=4`; FAR voids need `tier>=3`, nopair `tier>=4`; tier-5 memory block 772–1351 needs `tier>=5`; everything else in the new regions is ungated (setup has no tier at all).
9. `V.slot`/`V.suit` depend on the **viewer's own hand** and current trump (`_make_view`) — the same card maps to different bytes for different seats/trumps; `_fourth`/`_beyond`/`_missing` all index by `V.slot[c]`.
10. Verification evidence: all values above were reproduced against the built NEW engine (default-zero checks; big-table TABLE/FAR/tail byte values; steal bytes 24–27 and setup 571/572; rainbow/bomb flags 1526/1527 and play 262/264/267; skip byte 573 = 25/50; `_beyond` 25/50 for counts 5/6; `_missing` 100/17/33; tier-gate differentials), and corroborated by the repo's own tests (`tests/test_agent.py` slice `772:1352`; `tests/test_house.py` `old+16:old+74` and `play[204:]` assertions).
