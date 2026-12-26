# FORMAT-4 FEATURE ADDITIONS — byte-exact porting specification

**Source bases.** `NEW` = `C:\Users\cael\AppData\Local\Temp\Shengji-Bot-new` (HEAD `ab4500d`), `OLD` = `C:\Users\cael\AppData\Local\Temp\Shengji-Bot`. Unqualified `file:line` citations below are **NEW** `shengji_bot/engine/…`; OLD citations are marked `OLD:`. All offsets are **0-based byte offsets into the encoder's own output buffer `x`** (`uint8_t*`), half-open `[start,end)`. `ONE = 100` encodes 1.0; the network divides by 100 (`net.pyx:260-273`, `v[k] = x[index[k]] * (1.0/ONE)`) and skips zero bytes (`list_nonzero`).

**Verified constants** (`features.pxd:6-26`; card constants `rules.pxd:5-16`):

| name | value | source |
|---|---|---|
| ONE / SLOTS / MEMORY / NEAR | 100 / 58 / 5 / 8 | `features.pxd:7,8,9,24` |
| NCARD / NES / TRUMP / RAINBOW | 54 / 5 / 4 / 5 | `rules.pxd:5,9,8,10` |
| SMALL_JOKER / BIG_JOKER / MAXI | 52 / 53 / 18 | `rules.pxd:6,7,15` |
| PLAY_STATE_3 / PLAY_ACTION_3 / SETUP_DIM_3 | 1352 / 204 / 433 | `features.pxd:13-15` |
| **PLAY_STATE_4** = 1352+16+2·58 | **1484** | `features.pxd:16` |
| **PLAY_ACTION_4** = 204+58 | **262** | `features.pxd:17` |
| **SETUP_DIM_4** = 433+24+58 | **515** | `features.pxd:18` |
| TABLE / FAR | 56 / 16 | `features.pxd:19-20` |
| PLAY_STATE / PLAY_ACTION / SETUP_DIM | **1730 / 270 / 695** | `features.pxd:21-23` |
| HOLDERS / BELIEF | 6 / 348 | `features.pxd:25-26` |

I verified by simulating the pointer walks that the format-3 regions end **exactly** at 1352 / 204 / 433 and the totals come out to 1730 / 270 / 695.

**Global invariant:** every encoder starts with `memset(x, 0, <total>)` (`encode_state` :225, `encode_play` :425, `encode_bid` :583, `encode_bury` :607, `encode_call` :626), so **any byte not explicitly written below is 0x00**. The format-4/5 blocks are written through anchor pointers computed from the base *before* any pointer advancement (`last = x + PLAY_STATE_3` :224, `extra = x + PLAY_ACTION_4` :419, `last = x + SETUP_DIM_3` :520), so their absolute offsets are **fixed**, independent of `tier`, `R.n`, `R.played`, etc.

---

## 1. `encode_state` — format-4 region **[1352, 1484)** (132 = 16 + 2·SLOTS bytes)

`encode_state` is at `features.pyx:218-407`. Prerequisites computed first (:226-229): `V = _make_view(&R.T, R.hand[seat])` stored in `C.V`; `C.unseen = unseen_cards(R, seat, tier, …)`; `C.free_suit[es] = others_void(R, seat, tier, es)`.

| absolute | rel. to 1352 | size | writer (source) | tier gate | exact computation |
|---|---|---|---|---|---|
| [1352,1362) | 0–9 | 10 | `_house(R, last)` :382 (body :110-122) | **none — written at every tier** (comment :381 says "tier 1") | 10 house-rule scalars, fully specified in §5.4. Written to `last[0..9]` = `x[1352..1361]` |
| [1362,1368) | 10–15 | 6 | **nothing in `encode_state` ever writes `last[10..15]`** | — | **always 0x00** (reserved headroom; the setup encoders use `last[10..19]` for bidding flags, but `encode_state` does not) |
| [1368,1426) | 16–73 | 58 | `_fourth(V, R.hand[seat], last + 16)` :383 | **none — every tier** | for `c` in 0..53: if `R.hand[seat][c] > 3` then `x[1368 + V.slot[c]] = 100`. "I hold ≥4 copies of card c", one-hot over the 58 relabelled slots. Value is the binary flag 100, never a count |
| [1426,1484) | 74–131 | 58 | `if tier >= 4: _fourth(V, C.unseen, last + 16 + SLOTS)` :384-385 | **only `tier >= 4`**, else all 58 bytes stay 0 | for `c` in 0..53: if `C.unseen[c] > 3` then `x[1426 + V.slot[c]] = 100`. "≥4 copies of card c are unaccounted for" (card counting) |

Pointer arithmetic, exactly: `last = x+1352`; `last+16 = x+1368`; `last+16+SLOTS = x+1426`; `_fourth` writes at `(target)[V.slot[c]]` with `V.slot[c] ∈ [0,58)`, so the two 58-byte planes are `x[1368..1425]` and `x[1426..1483]`. `_fourth` body (:103-107): `for c in range(NCARD): if counts[c] > 3: x[V.slot[c]] = ONE`.

**Tier dependence, summarized:** bytes [1352,1426) are written at tiers 1–5 identically; bytes [1426,1484) only at tier ≥ 4. No other tier dependence exists in this region.

**⚠ TRAP — two writes that look like format-4 but land in format-5.** `:269` and `:276` write `last[PLAY_STATE_4 - PLAY_STATE_3 + 42]` and `...+ 43`. Since `PLAY_STATE_4-PLAY_STATE_3 = 132` and `last` is still `x+1352` there (it is only advanced at `:388`), these land at **absolute 1526 and 1527** — inside the format-5 region, at **offsets 42 and 43 of the `_table` block** `[1484,1540)`, which `_table` itself never writes (it uses indices 0..41 only, `:143-201`). Semantics, both inside `if R.played:` (:254):
- `x[1526] = 100` iff `R.lead.suit == RAINBOW` (5) — rainbow lead on the table (:268-270);
- `x[1527] = 100` iff `T.P.bombs && R.win.nu==1 && R.win.u[0].len==1 && R.win.u[0].w>=4` — current trick winner is a bomb (:275-276).

For a format-4 model these must be 0 (they are, unless the rainbow/bombs rules are in use). Do not place them in [1352,1484).

**Context — format-3 region ends exactly at 1352** (pointer walk `:232-379`, verified): `[0,174)` hand `_thermo` 3 planes · `[174,290)` trick `_plane`s · `[290,321)` 31 scalars · `[321,340)` 19 trick scalars · `[340,351)` 11 suit/point scalars · `[351,379)` 28 seat scalars · `[379,440)` 61 friend-card bytes · `[440,454)` tier-2 (14) · `[454,547)` tier-3 (`7*NES+SLOTS` = 93) · `[547,772)` tier-4 (`3*SLOTS + 7*NES + 3*NES+1` = 225) · `[772,1352)` tier-5 (≤ 5 × `2*SLOTS` = 580).
**Context — format-5 tail** (`:388-407`): `last += 132` → `_table` at `[1484,1540)`; FAR block `[1540,1556)`; if `R.d>4`: `_beyond(hand)` `[1556,1614)` and (tier≥4) `_beyond(unseen)` `[1614,1672)`; `_missing` `[1672,1730)`. Total 1730 ✓.

---

## 2. `encode_play` — format-4 region **[204, 262)** (58 = SLOTS bytes)

`encode_play` is at `features.pyx:415-494`. `counts[c]` = number of copies of card `c` in the candidate play `p`, computed at `:428-434` (`counts[p.c[i]] += 1`).

The whole format-4 block comes from **one call at `:436`**: `_fourth(&C.V, counts, x + PLAY_ACTION_3)`. Critically, `x` is still the **base** pointer there — the `x += 3*SLOTS` happens at `:437`, *after* — so the target is `x + 204`:

- for `c` in 0..53: if `counts[c] > 3` (the play contains ≥4 copies of the same card) then **`x[204 + C.V.slot[c]] = 100`**; otherwise the byte stays 0.
- All 58 bytes `[204,262)` are otherwise 0; the value is the binary flag 100, never a count.
- **Tier dependence: NONE.** `encode_play` has no `tier` parameter, and this block reads only `counts` and `C.V`. `C.V` is the View built by `encode_state` for the acting seat and is shared with `encode_play` (`agent.pyx:296-302` passes the same `&S.C`; `play_features` `features.pyx:660-675` likewise). `C.V` depends only on `R.T` and `R.hand[seat]`, not on tier. (`C.unseen`/`C.free_suit` do depend on tier but are not used by this block.)
- No later write touches `[204,262)`: after `:437` the pointer walks `[174,184)` (per-effective-suit used/remaining) then `[184,204)` (20 scalars) — format-3 ends exactly at 204 = `PLAY_ACTION_3`. Format-3 layout: `_thermo(&C.V, counts, 3, x)` :435 → `[0,174)`; suit block `[174,184)`; scalars `[184,204)`.

**⚠ TRAP — format-5 action tail.** `extra = x + PLAY_ACTION_4` (:419) = `x+262`; `extra[0..6]` are absolute `[262,269)`; **`extra[7]` = absolute 269 is never written** (stays 0). Semantics (`:482-494`): `extra[0]=100` iff `T.P.bombs && is_bomb(T,p)`; `extra[1]=flag(R.played>0 && win)`; `extra[2]=flag(R.played==0 && f.suit==RAINBOW)` — mind C short-circuit: `f.suit` is only read when `R.played==0`, in which case `f` was set by `format_from_play` at `:457` (port as `(R.played===0 && f.suit===5) ? 100 : 0` with `f` computed only in that branch); `extra[3]=max_c _q(counts[c]-4,4)` over `counts[c]>4`, only if `R.d>4`; `extra[4]=_q(p.n-12,12)` if `R.d>4 && p.n>12`; `extra[5]=100`, `extra[6]=flag(R.hn[seat]==1)` iff `R.H.jacks && R.rank==9 && p.n==1 && p.c[0]<52 && p.c[0]%13==9`. `win` is initialized `False` at `:423`, so `extra[1]` is safe.

---

## 3. Setup encoders — format-4 region **[433, 515)** (82 = 24 + SLOTS bytes), identical offsets in `encode_bid`, `encode_bury`, `encode_call`

All three call `_encode_setup(R, seat, T, V, x)` (`features.pyx:516-575`), which anchors `last = x + SETUP_DIM_3` (:520) and writes:

| absolute | rel. to 433 | size | source | exact computation | tier gate |
|---|---|---|---|---|---|
| [433,443) | 0–9 | 10 | `_house(R, last)` :521 (body :110-122) | same 10 house scalars as §1 — **reads only `R.rank`, `R.ksize`, `R.H.*`, `R.ff`; it does NOT use the passed `Trump T`** (so in `encode_bid` it reflects the current round rank, not the bid's hypothetical rank) | none |
| [443,453) | 10–19 | 10 | `:522-531` | `last[10]=flag(R.H.bidding==1)`, `[11]=flag(bidding==2)`, `[12]=flag(R.H.joker_bids==1)`, `[13]=flag(==2)`, `[14]=flag(==3)`, `[15]=flag(R.H.reinforce==1)`, `[16]=flag(==2)`, `[17]=flag(R.H.kitty_bid==1)`, `[18]=flag(R.H.friend_cards==2 && R.ff)`, `[19]=flag(R.H.friend_cards==3 && R.ff)` | none |
| [453,457) | 20–23 | 4 | never written | **always 0x00** | — |
| [457,515) | 24–81 | 58 | `_fourth(V, R.hand[seat], last + 24)` :532 | for `c` in 0..53: if `R.hand[seat][c] > 3` then `x[457 + V.slot[c]] = 100` (since `last+24 = x+457`) | **none — setup encoders have no `tier` parameter at all** |

**Per-encoder differences** (only `V`, `seat`, `T` differ; offsets identical):
- **`encode_bid`** (:577-601): `top = b if b.count else &R.bid` (:581); builds a **hypothetical** trump `trump_init(&T, bid_rank(R, top.seat>=0 ? top.seat : seat), (top.seat<0 || top.card>=SMALL_JOKER) ? -1 : top.card//13, &R.H.P)` (:584-585); `V = _make_view(&T, R.hand[seat])` (:586); `_encode_setup(R, seat, &T, &V, x)` (:587). So `[457,515)` is over the **bidder's** hand, relabelled under the trump that would stand **after** this bid/pass. `bid_rank(R,s) = R.open_seat ? R.ranks[s] : R.rank` (`game.pyx:186-188`).
- **`encode_bury`** (:603-621): `s = R.burier` (:605) — *OLD clone used `R.landlord`, see §4*; `V = _make_view(&R.T, R.hand[s])` (:608); `_encode_setup(R, s, &R.T, &V, x)` (:609). Block over the **burier's** hand under the current trump.
- **`encode_call`** (:623-638): `s = R.landlord` (:625); `V = _make_view(&R.T, R.hand[s])` (:627); `_encode_setup(R, s, &R.T, &V, x)` (:628). Block over the **landlord's** hand.

**Context — format-3 setup region `[0,433)` usage:** `_encode_setup` head `[0,234)` (writes actually reach byte 224; `:540-575`); `encode_bid` tail `[234,244)` (:588-600); `encode_bury` tail `[244,366)` (:610-620); `encode_call` tail `[366,433)` (:631-638) — `encode_call` is what fixes `SETUP_DIM_3 = 433`.

**⚠ TRAPS — format-5 setup tail** (after `last += SETUP_DIM_4-SETUP_DIM_3` = 82, `:533`): `_table(R, seat, last)` writes `[515,571)`; `last[TABLE]` = **abs 571** = `flag(R.phase==STEAL)` (:535); `last[TABLE+1]` = **abs 572** = `flag(R.phase==BURY && seat != R.landlord)` (:536); if `R.d>4`, `_beyond(V, R.hand[seat], last+TABLE+8)` writes `[579,637)` (:537-538); `_missing(R, V, last+TABLE+8+SLOTS)` writes `[637,695)` (:539). Bytes `[573,579)` are unused **except** `encode_call` `:629-630`, which writes `x[SETUP_DIM_4 + TABLE + 2]` = **absolute 515+56+2 = 573** = `_q(skip-3, 4)` when `skip > 3`. Total 695 ✓.

---

## 4. CRITICAL: is the `View` suit-relabelling used only by format-4/5 slices? **No — the format-3 slices use it too, in both clones.**

**Evidence.**
1. **OLD clone has `View`.** `OLD:features.pxd:19-21` defines `ctypedef struct View { uint8_t slot[NCARD]; uint8_t suit[NES]; }` and `:25-28` defines `Context` containing `View V`. `OLD:features.pyx:51-79` defines `_make_view` — I diffed the function bodies: **`_make_view`, `_q`, `_flag`, `_thermo`, `_plane`, `_relation` are byte-identical between OLD and NEW** (`NEW:features.pyx:54-92,95-100,203-216`).
2. **The OLD clone on disk is byte-identical** (after CRLF normalization) to NEW-repo commit **`36d781a` "Guess hidden cards with a belief network and add the level 6 recipe"** — the format-3 commit (`PLAY_STATE=1352, PLAY_ACTION=204, SETUP_DIM=433`, `OLD:features.pxd:10-12`).
3. **Git history (NEW repo):** `View`/`_make_view` first appear in **`dceed36` "Encode positions in tiers, with card counting only at tier 4"** (where `PLAY_STATE` was still 772); format-3 dims 1352/204/433 appear in `219ef75` and `36d781a`; the **format-4 block** (`PLAY_STATE_3+16+2*SLOTS`, `PLAY_ACTION_3+SLOTS`, `SETUP_DIM_3+24+SLOTS`) appears in **`3dcc2c2` "Support the online game's house rules and no-trump rank"**; the `_4` constant names plus `TABLE`/`FAR` blocks (**format 5**) appear in **`83207d1` "Support every table and rule of the online game"**. So `View` **predates format 4 by two commits**. I also confirmed `3dcc2c2`'s `_house`/`_fourth`/`_encode_setup` header are identical to HEAD, i.e. the format-4 region did not change between format 4 and format 5.
4. **Every card-indexed write in the OLD format-3 slices goes through the View:** `OLD:features.pyx:112` (`_make_view` call), `:152` (`x[12+V.suit[R.lead.suit]]`), `:158-159`, `:175` (`x[V.slot[R.fcard[i]]]`), `:209`, `:212` (kitty `x[7*NES+V.slot[i]]`), `:222`, `:226-227`, `:235`, `:248-250` (tier-5 `x[V.slot[i]]`); `_thermo` (`:87`) and `_plane` (`:93`) index by `V.slot`; `OLD` `encode_play` `:282-284` (`C.V.suit`) plus `_thermo(&C.V,…)`; `OLD` `_encode_setup` `:376-379` (`V.suit`); `OLD` `encode_bury` `:419,:421`; `OLD` `encode_call` `:438`. The only non-View indexing anywhere is the **rank** one-hot `x[T.rank]` (rank 0..12) — a rank index, not a card index.

**How card indexing works (identical mechanism in old and new slices).** There is no raw card-id indexing in feature space. Card id `c ∈ [0,54)` (`c = suit*13 + rank`, suits 0..3, ranks 0..12; 52 = small joker, 53 = big joker, `rules.pxd:5-8`) maps to one of **SLOTS = 58** slots via `V.slot[c]`; effective suit `es ∈ [0,5)` (0..3 plain, 4 = TRUMP; `RAINBOW = 5` is a lead-suit sentinel, never an effective suit) maps to one of **5 columns** via `V.suit[es]`. `_make_view(T, hand, V)` (`features.pyx:64-92`) computes, from `Trump T` and a hand:
```
len[s] = Σ_{r ≠ T.rank} hand[s*13+r]  for s in 0..3;  if s == T.suit: len[s] = 1000   // trump suit forced first
order = stable insertion sort of [0,1,2,3] by len DESCENDING;  col[order[i]] = i
for c in [0,52):  s = col[c//13];  V.slot[c] = (c%13 == T.rank) ? 52+s : s*13 + (c%13)
V.slot[52] = 56;  V.slot[53] = 57
V.suit[4] = 0;  for s in 0..3:  V.suit[s] = col[s] + (T.suit < 0 ? 1 : 0)
```
Consequences (verified by simulation): slots 0..51 are column-major — column `j` owns slots `13j..13j+12`, holding the 12 non-trump-rank cards of the suit with `col==j` at position `rank`, with a **permanent hole at `13j+T.rank`**; slots 52..55 hold the four trump-rank cards at `52+col[suit]`; 56/57 are the jokers. **Exactly 4 of the 58 slots are never written** for a given view: `{13j+T.rank : j=0..3}` when `T.rank ≤ 12`, or `{52,53,54,55}` when `T.rank == 13` (the no-trump rank, where no card has that rank, `game.pxd:52`). With a trump suit (`T.suit ≥ 0`), `col[T.suit]=0`, plain suits occupy columns 1..3 and column 4 is unused (`V.suit[T.suit]=0` collides with `V.suit[TRUMP]=0`, but effective suit `T.suit` is empty then — all its cards are TRUMP per `trump_init`, `rules.pyx:40-88` — and the `es` loops run ascending 0..4 so `es=TRUMP=4` writes last and wins; preserve that loop order). Without a trump suit (`T.suit < 0`), plain suits occupy columns 1..4 by decreasing length and all 5 columns are used.
Worked examples (verified): `T.rank=0, T.suit=0`, non-rank hand lengths `[5,3,7,2]` → `len=[1000,3,7,2]`, `order=[0,2,1,3]`, `col=[0,2,1,3]`, `V.suit=[0,2,1,3,0]`, rank cards `c=0,13,26,39` → slots `52,54,53,55`, holes `{0,13,26,39}`. `T.rank=13, T.suit=-1`, lengths `[4,9,6,1]` → `col=[2,0,1,3]`, `V.suit=[3,1,2,4,0]`, holes `{52,53,54,55}`.

**Behavioral differences between OLD and NEW *inside* the format-3 slices** (indexing mechanism unchanged — both use `View` — but these exist; every one is a no-op on the old envelope of **4–8 players, 2–4 decks, default house rules**, which is why format-3 `.npz` files still load via zero-padding in `model.py:add_inputs`):
1. Kitty-visibility gate: NEW `:338` `if seat == R.burier` vs OLD `:210` `if seat == R.landlord` (`R.burier` = landlord unless the kitty was stolen, `game.pxd:59`; `OLD:game.pxd` has **no** `burier`/`ranks[]`/`Scale`/`copies`/`House` fields at all).
2. Seat loops capped: NEW `:287,:334,:347` `range(1, min(R.n, NEAR))` vs OLD `:165,:206,:219` `range(1, R.n)`; NEW guards `:240` `if R.n <= NEAR`, `:242` `if 2 <= R.d <= 4` (and `:544,:546` in `_encode_setup`) vs OLD unconditional `:126-127`, `:355-356`. Far seats (k ≥ 8) are instead summarised in the format-5 FAR block (`:391-401`).
3. Tier-2 score scale: NEW `:222` `need = R.S.need` with `_q(v, need)` and boundaries from `S.need/S.free/S.step` (`:305-329`) vs OLD `:109` `step = 20*R.d`, denominators `2*step` (`:196-199`), boundaries `(step*i)//2`. **Numerically identical on the default scale** (`game.pyx:93-95`: `S.step = d*(20+H.step)+H.step_extra`, `S.need = S.step*(2+H.turnover)`, `S.free = S.need+S.step*(1+H.deadzone)`; with `H.step=step_extra=turnover=deadzone=0` → `S.step=20d, S.need=40d, S.free=60d`; both yield denominator 40d and thresholds 0,10d,20d,…,90d — I checked all ten boundaries in integer arithmetic).
4. `unseen_cards`: NEW `moves.pyx:72-86` uses `R.copies[c] - R.hand[seat][c]` and `seat == R.burier`; OLD `moves.pyx:60-74` uses `R.d - R.hand[seat][c]` and `seat == R.landlord`. Identical when no cards were removed from the decks (`copies[c]==d`) and no steal. **This feeds `C.unseen`, hence the format-4 block `[1426,1484)`.**
5. `encode_play` "safe": NEW `:463,:480` uses `_holds_up` = `beatable(T, unseen, f) < 0` (`features.pyx:410-412`; `rules.pyx:1092-1110`) plus a RAINBOW guard, vs OLD's per-unit `unit_beatable` loop; equivalent on the old envelope (`beatable` returns −1 iff no unit is beatable, and returns −1 immediately when the suit count is 0, matching the old loop's all-False result).
6. `encode_bid`: NEW `:584-585` `trump_init(&T, bid_rank(R, …), …, &R.H.P)` (4-arg, `rules.pyx:40`) vs OLD `:393` `trump_init(&T, R.rank, …)` (3-arg, no `Policy`). Identical when all seats share one rank and `P` is all zeros.
7. `encode_bury`: NEW `:605` `s = R.burier` vs OLD `:413` `s = R.landlord`.
8. `encode_call`: NEW `:633` `if skip < 4` guard and `:637` `min(R.called, 3)` vs OLD unconditional `x[SLOTS+skip]` / `range(R.called)` (OLD `MAXF=3`); identical for `skip≤3`, `called≤3`.
9. `encode_holders` (belief **target**, not an input): NEW `:509-511` clamps with `max(0, …)` and gates the kitty on `seat != R.burier`; OLD `:339-341` did not clamp and used `R.landlord`.

**Recommendation:** port the **NEW** code exactly as written — that is what format-4/5 `.npz` files were trained against — and note that on default tables it reproduces the OLD format-3 bytes, which is what makes old models compatible.

---

## 5. Helper functions these regions call — semantics to port

- **`_q(num, den)`** `features.pyx:54-57`: `v = (num*100 + den//2) // den` with **C integer division (truncation toward zero)**; return `0 if v<0 else 250 if v>250 else v`. `den > 0` in all call sites; whenever `num*100+den//2 ≥ 0`, trunc == floor, so `Math.floor` is safe; when the numerator is negative the result is negative and clamps to 0 either way. Net effect: round-half-up of `100*num/den`, saturated to `[0,250]`.
- **`_flag(b)`** `:60-61`: `100 if b else 0`.
- **`_make_view(T, hand, V)`** `:64-92`: fully specified in §4 (port exactly, including the stable descending sort and the `T.suit`/`T.rank` special cases).
- **`_house(R, x)`** `:110-122` — writes `x[0..9]` (used at abs `[1352,1362)` in `encode_state` and `[433,443)` in setup):
  `named = R.H.friends != 0 ? R.H.friends : friends(R.n)` with `friends(n) = floor(n/2) - 1` (`game.pyx:60-61`);
  `x[0] = R.ff ? _q(named,2) : 0`; `x[1] = _q(R.ksize,10)`; `x[2] = flag(R.H.power)`; `x[3] = flag(R.H.throw_penalty)`; `x[4] = flag(R.H.bonus && R.ff)`; `x[5] = flag(R.H.uncapped)`; `x[6] = flag(R.H.single_join && R.ff)`; `x[7] = flag(R.H.friend_cards==1 && R.ff)`; `x[8] = flag(R.rank==13)`; `x[9] = flag(R.H.first_bidder)`.
  `House` fields: `game.pxd:33-44`; `Round` scalar fields (`n,d,ff,phase,rank,ranks[],landlord,open_seat,burier,turn,ncards,drawn,ksize,buried,S,total,copies[],T,bid,…`): `game.pxd:47-100`.
- **`_fourth(V, counts, x)`** `:103-107`: `for c in [0,54): if counts[c] > 3: x[V.slot[c]] = 100`. Binary flag; `counts` is a per-card copy-count array (`R.hand[seat]`, `C.unseen`, or the play's `counts`). `V.slot` is injective, so no write ever collides.
- **`_thermo(V, counts, planes, x)`** `:95-100`: `for c: for k in [0, min(planes, counts[c])): x[k*58 + V.slot[c]] = 100` (plane k = "at least k+1 copies"). Used by the adjacent format-3 planes; shares `V` with the format-4 blocks.
- **`unseen_cards(R, seat, tier, out)`** `moves.pyx:72-86`: `out[c] = R.copies[c] - R.hand[seat][c]`; `if tier>=4: out[c] -= R.seen[c]`; `if tier>=3 && seat==R.burier: out[c] -= R.kitty[c]`; `if tier<4:` subtract every card currently on the table (`for k in [0,R.played): s=(R.leader+k)%R.n; for each card in R.plays[s]: out[card] -= 1`). **All these arrays are `uint8_t`: C assigns through integer promotion then wraps mod 256, so mask with `& 0xFF` after each add/sub in TS** — `_fourth`'s `> 3` test would otherwise misread a wrapped value.
- **`others_void(R, seat, tier, es)`** `moves.pyx:88-95`: `false` if `tier<3`; else `true` iff `∀ s ≠ seat: R.voids[s][es] != 0`. (Feeds `C.free_suit`, used by `encode_play`'s format-3 safe flag, not by the format-4 blocks.)
- **`friends(n)`** `game.pyx:60-61` = `floor(n/2)-1`; **`bid_rank(R,seat)`** `game.pyx:186-188` = `R.open_seat ? R.ranks[seat] : R.rank`; **`trump_init(T, rank, suit, P)`** `rules.pyx:40-88` (builds `T.es/T.pos/T.order/T.n/T.idx/T.opos/T.succ/T.nsucc/T.order_all`, copies `*P` into `T.P` if `P != NULL`) — needed because `encode_bid` builds a hypothetical `Trump` and `_make_view` reads `T.rank`/`T.suit`; **`card_points(c)`** `rules.pxd:126-135` (0 for `c≥52`; `r=c%13`; 5 if `r==3`; 10 if `r==8||r==11`; else 0); **`suit_counts(T,hand,es,cnt)`** `rules.pxd:138-143` (`cnt[i]=hand[T.order[es][i]]` for `i<T.n[es]`, returns the sum); **`beatable`** `rules.pyx:1092-1110` / **`unit_beatable`** `:1075-1090` / **`is_bomb`** `:692-701` / **`format_from_play`** `:292-313` / **`beats`** `:974-1073` — only needed for `encode_play`'s format-3/format-5 flags, not for the format-4 blocks themselves.

---

## 6. Where these bytes land in the network input vector (for `.npz` weight layout)

- Buffers (`agent.pyx:132-134`): `state[PLAY_STATE=1730]`, `action[MAXC][PLAY_ACTION=270]`, `setup[MAXO][SETUP_DIM=695]`.
- **Play net**: `net_input(A.play, S.state, 0, PLAY_STATE, NULL, S.base)` then `net_input(A.play, S.action[i], PLAY_STATE, PLAY_ACTION, S.base, …)` (`agent.pyx:296-303`; `net.pyx:260-273`) → concatenated first-layer inputs = `[0,1730)` play_state ‖ `[1730,2000)` play_action. Hence **format-4 state bytes = inputs `[1352,1484)`; format-4 action bytes = inputs `[1730+204, 1730+262) = [1934,1992)`**; format-5 action bytes `[1992,2000)`.
- **Setup net**: single part, inputs `[0,695)`; **format-4 = `[433,515)`**.
- **Belief net**: input = play_state `[0,1730)`, target `BELIEF = SLOTS*HOLDERS = 58*6 = 348` (`features.pxd:25-26`; `encode_holders` `features.pyx:497-513`).
- **Model format gating** (`model.py`): `FORMAT = 5` (`model.py:17`); `OLD_DIMS = {3: {play_state:1352, play_action:204, setup:433}, 4: {play_state:1484, play_action:262, setup:515}}` (`features.pyx:646-649`); `add_inputs` (`model.py:38-56`) zero-pads an older model's first-layer weights, mapping each old part onto the **first** `old_dim` bytes of the same part in the new layout (`_blocks`, `model.py:27-34`) — confirming the per-part "append at end" layout, and that a format-3/4 model simply has **zero weights** on the format-4/5 bytes (so nonzero values there are harmless for old models).

---

## 7. One-page summary of the format-4 bytes

| encoder | absolute range | size | content | tier gate |
|---|---|---|---|---|
| `encode_state` | `[1352,1362)` | 10 | `_house(R)` scalars (`_q(named,2)` if ff, `_q(ksize,10)`, power, throw_penalty, bonus&&ff, uncapped, single_join&&ff, friend_cards==1&&ff, rank==13, first_bidder) | none |
| `encode_state` | `[1362,1368)` | 6 | **always 0** (unwritten) | — |
| `encode_state` | `[1368,1426)` | 58 | `x[1368+V.slot[c]] = 100` iff `R.hand[seat][c] > 3` | none |
| `encode_state` | `[1426,1484)` | 58 | `x[1426+V.slot[c]] = 100` iff `C.unseen[c] > 3` | **tier ≥ 4 only** |
| `encode_play` | `[204,262)` | 58 | `x[204+C.V.slot[c]] = 100` iff `counts[c] > 3` (≥4 copies of card c in this play) | none |
| `encode_bid`/`encode_bury`/`encode_call` (via `_encode_setup`) | `[433,443)` | 10 | `_house(R)` (same 10 scalars; reads `R.*`, not the passed `T`) | none |
| same | `[443,453)` | 10 | flags: `bidding==1`,`bidding==2`,`joker_bids==1/2/3`,`reinforce==1/2`,`kitty_bid==1`,`friend_cards==2&&ff`,`friend_cards==3&&ff` | none |
| same | `[453,457)` | 4 | **always 0** (unwritten) | — |
| same | `[457,515)` | 58 | `x[457+V.slot[c]] = 100` iff `R.hand[seat][c] > 3`, with encoder-specific `V`/`seat` (bid: bidder's hand under hypothetical post-bid trump; bury: `R.burier`'s hand under `R.T`; call: `R.landlord`'s hand under `R.T`) | none (no tier param) |

Everything else in each buffer is 0 from the initial `memset`, except the explicitly listed format-3 and format-5 writes — in particular the **format-5** writes at state abs `1526/1527` (rainbow-lead / bomb-winner flags, TABLE-block offsets 42/43), action abs `[262,269)` (`extra[0..6]`, `extra[7]`=abs 269 always 0), and setup abs `571/572/573` + `[579,637)` + `[637,695)`, which must not be confused with the format-4 regions above.
