# Shengji-Bot format-5 engine — network policy path (`worlds=0`): complete porting specification

**Legend:** `N:` = `Shengji-Bot-new/shengji_bot/…` (format 5), `O:` = `Shengji-Bot/shengji_bot/…` (format 3). All line numbers verified against the files on disk. Everything in §1–§4, §7 was **additionally verified empirically** by running the compiled NEW engine (`Shengji-Bot-new/build/lib.win-amd64-cpython-313`, imported read-only): byte-layout dumps at tiers 1–5, 12 consecutive end-to-end decision matches vs. a manual numpy reimplementation, splitmix64 prediction of eps=1 choices (8/8), and eps=0 seed-independence.

## 0. Constants (N:engine/features.pxd:6-26, N:engine/net.pxd:32-36, N:engine/moves.pxd:6-7, N:engine/rules.pxd:3-15, N:engine/game.pxd:5-14)

| Constant | Value | Source |
|---|---|---|
| `ONE` | 100 (byte value meaning 1.0) | features.pxd:7 |
| `SLOTS` | 58 (card slots after suit relabelling) | features.pxd:8 |
| `MEMORY` / `HOLDERS` / `BELIEF` | 5 / 6 / 348 (=58·6) | features.pxd:9,25-26 |
| `PLAY_STATE_3` / `PLAY_ACTION_3` / `SETUP_DIM_3` | 1352 / 204 / 433 | features.pxd:13-15 |
| `PLAY_STATE_4` / `PLAY_ACTION_4` / `SETUP_DIM_4` | 1484 / 262 / 515 (= _3 + 16+2·58 / +58 / +24+58) | features.pxd:16-18 |
| `TABLE` / `FAR` / `NEAR` | 56 / 16 / 8 | features.pxd:19-20,24 |
| **`PLAY_STATE` / `PLAY_ACTION` / `SETUP_DIM`** | **1730 / 270 / 695** | features.pxd:21-23 |
| `PLAY_DIM` (play-net input) | 2000 = 1730+270 | agent.pyx:103 |
| `HEADS` / `BATCH` / `MAXH` / `MAXL` | 3 / 16 / 1024 / 6 | net.pxd:33-36 |
| `MAXC` (max candidates) | 160 | moves.pxd:7 |
| `MAXO` (max setup options) | 224 = 14·MAXD (OLD: 64) | agent.pyx:104 (O:104) |
| `NCARD`/`SMALL_JOKER`/`BIG_JOKER`/`TRUMP`/`NES`/`RAINBOW` | 54 / 52 / 53 / 4 / 5 / 5 | rules.pxd:4-9 |
| `MAXD`/`MAXN` | 16 / 16 (OLD: 4 / 8) | rules.pxd:10-11 (O:rules.pxd:9-10) |
| `MAXB` | 96 = 6·MAXD | game.pxd:14 |
| `DEAL_SHARE` | 0.05 | agent.pyx:97 |

Feature primitives (N:engine/features.pyx): `_q(num,den)` = `clamp(trunc((num*100 + den//2)/den), 0, 250)` — round-half-up of num/den·100, saturated (`:54-57`); `_flag(b)` = 100 or 0 (`:60-61`); `_thermo(V,counts,planes,x)`: for each card c, for k < min(planes, counts[c]): `x[k*58 + V.slot[c]] = 100` (`:95-100`); `_plane(V,p,x)`: `x[V.slot[c]] = min(250, x[V.slot[c]] + 50)` per card (`:203-206`); `_fourth`: `x[V.slot[c]] = 100` if counts[c] > 3 (`:103-107`); `_beyond`: `x[V.slot[c]] = _q(counts[c]-4, 4)` if counts[c] > 4 (`:125-130`); `_missing`: `x[V.slot[c]] = _q(R.d - R.copies[c], R.d)` if copies < d, skipped entirely if `R.ncards == 54*R.d` (`:133-140`).

**View / slot relabelling** (`_make_view`, features.pyx:64-92): plain suits are sorted by hand length descending (trump suit forced length 1000 → column 0); `col[s]` = column of suit s. Card c (0..51): `V.slot[c] = 52+col[c//13]` if `c%13 == T.rank` else `col[c//13]*13 + c%13`; jokers → 56, 57. `V.suit[TRUMP]=0`; plain suit s → `col[s] + (1 if T.suit<0 else 0)` (columns 0..4).

## 1. Turn-by-turn decision flow (`worlds=0`)

Round loop `play_round` (N:agent.pyx:693-714): `round_draw` deals until someone must act; then per phase: `PLAY` → `choose_play` + `apply_play`; `DRAW` **or `STEAL`** → `choose_bid` + `apply_bid`; `BURY` → `choose_bury` + `apply_bury` (one card per iteration); `CALL` → `choose_call` + `apply_call`. For interactive play, `Player.choose`/`Player.act` (N:agent.pyx:935-991) dispatch the same functions per phase; `choose` is non-mutating (bury/call are planned card-by-card on a **copy** `W` of the Round, `:955-967`), `act` applies one action (bury one card `:976-979`, call one friend `:980-983`).

**Which net when:** PLAY phase → **play net** (input 2000 = `[state 1730 | action 270]`). DRAW/STEAL (bid), BURY, CALL → **setup net** (input 695). Belief net → **never** at worlds=0 (only used inside `search` N:agent.pyx:641-643 and `Player.sample_deal` `:911-914`). Constructor enforces `play.inputs==2000`, `setup.inputs==695`, both `outputs==3`, `belief.inputs==1730 && outputs==348` (N:agent.pyx:741-747).

### 1.1 Play decision — `score_plays` + `choose_play` (N:agent.pyx:279-328)

1. `play_moves(cache, R, seat, tier, &S.M)` (`:283`; moves.pyx:678-683) — deterministic candidate list, ≤160, deduped by summed per-card hash `_mix` (moves.pyx:48-67). Leading (`R.played==0`) → `_lead_moves` (moves.pyx:389-436): rainbow leads first if enabled, then per effective suit es=0..4: safe-throw, whole-suit throw, tractors/runs by width w descending, then groups by width descending. Following → `_follow_moves` (moves.pyx:630-675). **Candidate order is deterministic and tier-dependent; it defines tie-break order.**
2. If `M.n == 1`: `q[0]=0`, return (`:284-286`); `choose_play` returns 0 immediately (`:315-316`) — **no encoding, no net eval, no RNG draw, no tape record**.
3. `kind==RANDOM`: `q[i]=rnd_unit(g)` (`:287-290`). `kind==RULES`: `unseen_cards` + `_rule_play` (`:291-295`). (Not the net path.)
4. **NET:** `encode_state(R, seat, tier, &S.C, S.state)` **once** (`:296`) — also fills `Context C` (View, `unseen`, `free_suit`) shared by all `encode_play` calls.
5. `net_input(A.play, S.state, 0, PLAY_STATE, NULL, S.base)` (`:297`): `S.base = b0 + Σ_{j: state[j]≠0} (state[j]/100)·W0[j]` (float32; net.pyx:260-276).
6. Per candidate i, in chunks of `BATCH=16` (`:298-307`): `encode_play(R, seat, &S.C, &S.M.p[i], S.action[i])` (`:302`); `net_input(A.play, S.action[i], PLAY_STATE, PLAY_ACTION, S.base, S.acc[i])` (`:303`) → `acc_i = S.base + Σ_{j: action[j]≠0} (action[j]/100)·W0[1730+j]`.
7. `net_finish(A.play, S.acc[0], k, out)` (`:304`): hidden layers `h = ReLU(h·W_l + b_l)` (ReLU implemented as "only units with value > 0 propagate", net.pyx:279-313), **final layer linear** → `out[i] = (o_win, o_levels, o_points)`, the expected outcome vector after candidate i.
8. **`q[i] = _value(A, out[i]) = goal[0]·out[i][0] + goal[1]·out[i][1] + goal[2]·out[i][2]`** (`:306`, `_value` at `:182-183`), C `float` (float32) arithmetic, evaluated left-to-right `((g0·o0 + g1·o1) + g2·o2)`.
9. `choose_play` (`:310-328`): if `eps > 0 && rnd_unit(g) < eps` → `k = rnd_below(g, M.n)` — **uniform over ALL candidates** (`:317-318`); else (`worlds==0` skips `search`, `:320-321`) `k = _argmax(q, n)` (`:322`). **`_argmax` (`:264-269`): scan i=1..n-1, replace best only if `q[i] > q[best]` (strict) → first index wins ties; the `Rng* g` parameter is unused. No softmax, no sampling, no temperature.**
10. Training tapes only: if `tape && slot>=0` record `[state(1730) | action_k(270)]` (`:323-324`); if `deals tape && slot>=0 && rnd_unit(g) < 0.05` also record state + `encode_holders` answer (`:325-327`). Inert for `Player.choose/act` (tapes NULL).

**TS equivalent:** `x = concat(state_bytes, action_bytes)` (2000 uint8); `out = MLP(x/100)`; `q_i = goal·out_i`; `k = firstArgmax(q)`; with prob `eps` (one `rnd_unit` draw, only if eps>0) pick `rnd_below(n)` instead.

### 1.2 Bid (DRAW/STEAL) — `choose_bid` (N:agent.pyx:360-375)

- `opts[0]` = pass (`card=0, count=0`); `n = 1 + bid_options(R, R.turn, &opts[1])` (`:363-368`). **NEW: `R.loose` is forced to `False` around `bid_options`** (`:366-369`) so bots never repeat a bid. Option order (game.pyx:218-244): for i=0..3 card = `i*13 + bid_rank(R,seat)` (suit i), i=4,5 → small/big joker; within a card, counts k=1..hand[card] ascending, kept if they outbid the top bid (or reinforce rules). So order = pass, then per card ascending, per count ascending.
- NET: `encode_bid(R, R.turn, &opts[i], S.setup[i])` per option (`:370-372`) — 695 bytes each. `encode_bid` (features.pyx:577-600) builds a **hypothetical trump** `T` via `trump_init(&T, bid_rank(R, top.seat>=0?top.seat:seat), -1 if top.seat<0 or top.card>=SMALL_JOKER else top.card//13, &R.H.P)` (`:584-585`), then `_encode_setup` under that T, then 10 option features at byte offset `3*SLOTS+60 = 234` (`:588-600`).
- `_pick_setup` (agent.pyx:331-357): `n==1` → return 0 **before any net eval/RNG** (`:336-337`). NET: setup net evaluated on each `S.setup[i]` (input offset 0, length 695, start=NULL → biases), batched 16 (`:338-347`); `q[i] = _value(A, out[i])`. Then same eps/argmax as play (`:351-354`). Tape records `S.setup[k]` (`:355-356`). Result `opts[k]`; `count==0` → pass.

### 1.3 Bury (BURY) — `choose_bury` (N:agent.pyx:378-389)

- Options: every card `c` in 0..53 with `R.hand[R.burier][c] > 0`, **ascending c** (`:381-388`). **NEW uses `R.burier`; OLD used `R.landlord`** (O:agent.pyx:359,366) — differs only when the kitty was stolen (`H.steal`).
- NET: `encode_bury(R, c, S.setup[n])` per option (`:385`); inside, seat = `R.burier` (features.pyx:605). Option features at offset `3*SLOTS+70 = 244`: candidate one-hot `[244,302)`, kitty contents `_q(kitty[c],2)` at `[302,360)`, 6 scalars at `[360,366)` (features.pyx:610-620).
- `_pick_setup` as above, seat = `R.burier` (`:389`). `Player.choose` buries **all** remaining `ksize-buried` cards sequentially on a Round copy, re-encoding after each (agent.pyx:956-961); `act`/`play_round` bury one card per call.

### 1.4 Friend-call (CALL) — `choose_call` (N:agent.pyx:392-439, **rewritten vs OLD**)

- Enumeration (`:400-436`): two passes `most`=0,1; ranks `r`=12..0 skipping `R.rank`; suits s=0..3 → `c = s*13+r`; copies `k` in `range(R.copies[c])` (most=0, "not copies nobody can play") or `range(R.d)` (most=1); keep if `call_ok(R,c,k)` (game.pyx:434-447: bounds, `friend_cards` restrictions, no duplicate (card,skip)). If `H.friend_cards==1 && most==0`, also append the four `R.rank` cards and both jokers (`:416-423`). Options `(oc[n],ok[n])` in enumeration order; NET → `encode_call(R,c,k,S.setup[n])` (`:430-431`). **Break after the first pass that produced any option** (`:435-436`).
- `encode_call` (features.pyx:623-638): `_encode_setup` under current `R.T` for the **landlord's** hand; option features at offset `3*SLOTS+70+2*SLOTS+6 = 366`: card one-hot `[366,424)`, skip one-hot `x[58+skip]` for skip<4 at `[424,428)`, `x[58+4]=_q(hand[card],2)` @428, `x[58+5]=flag(hand>skip)` @429, up to 3 already-called flags `@[430,433)`; **skip>3 → `x[SETUP_DIM_4+TABLE+2] = x[573] = _q(skip-3,4)`** (`:629-630`).
- `_pick_setup(..., seat=R.landlord)` (`:437`). `Player.choose` names all friends on a copy (`:962-967`); `act` one at a time (`:980-983`).

## 2. Exact scoring formula (summary)

```
state  = encode_state(R, seat, tier)            # 1730 bytes, once per decision
cands  = play_moves(...)                        # deterministic order, ≤160
for each candidate i: action_i = encode_play(R, seat, C, cands[i])   # 270 bytes
x_i    = concat(state, action_i)                # 2000 bytes
out_i  = MLP_play(x_i / 100)                    # float32; ReLU hidden, linear 3-head
q_i    = g_win·out_i[0] + g_levels·out_i[1] + g_points·out_i[2]      # float32, left-to-right
k      = firstArgmax(q)                         # strict >, lowest index wins ties
         (with prob eps: k = rnd_below(n) instead — uniform over all n)
```
Setup decisions: same formula with `MLP_setup(encode_bid/bury/call(...))` (695 bytes, offset 0). The 3 heads are trained to predict `outcome()` (N:agent.pyx:168-179): `out[0] = side if R.defended else -side`; `out[1] = side·clamp(-5..5, levels)/3` with `levels = -5 if R.fallen else R.delta`; `out[2] = side·clamp(-1..1, (R.S.need - R.att)/R.S.need)`; `side = +1 if R.team[seat]==1 else -1`. `goal` comes from model meta (float32-rounded on assignment, agent.pyx:757); Agent default `(1/3,1/3,1/3)` (`:725`); bundled models have learned goals (e.g. level3 ≈ `[0.336, 0.163, 0.501]`).

**MLP inference exactness** (N:engine/net.pyx:260-313): first layer accumulates **only non-zero input bytes**, value `byte * float32(1/100)`, row `W0[offset+idx]`; hidden layers propagate only activations `> 0` (ReLU), output layer linear. Weights in `.npz` are **float16**, cast to float32 on load (model.py:169); `real` = float32 except ARM-FP16 builds; MSVC+AVX2 builds re-quantize weights to float16 storage (net.pxd:16-23) — no-op for float16-sourced weights. Summation order is a fixed 8-way tree (net.pyx `add_rows`, `:139-156`); a float64 TS port matches to ~2e-7 (verified) — only exact float32 ties could flip, so use `Math.fround` per operation if bit-exact tie behavior matters.

## 3. Feature byte layouts (format 5) — verified empirically

**PLAY_STATE (1730)** — `encode_state` (features.pyx:218-407; `memset` 1730 first, `:225`):

| Bytes | Content | Source lines |
|---|---|---|
| [0,174) | own hand thermo, 3 planes × 58 slots | :232-233 |
| [174,232) | led play plane (`_plane`, +50/card) if `R.played` | :234-237 |
| [232,290) | current winning play plane if `R.played` | :235-236 |
| [290,321) | 31 scalars: rank one-hot @290+rank (0..13), no-trump flag @303, n one-hot @304+(n-4) **only if n≤8**, d one-hot @309+(d-2) **only if 2≤d≤4**, ff @312, seat==landlord @313, team==1 @314, team==0 @315, team<0 @316, played==0 @317, played==n-1 @318, `_q(played,n)` @319, `_q(hn,25)` @320 | :238-253 |
| [321,340) | 19 trick features if played: relation-to-winner one-hot @321..323, remaining-seat relation counts `_q(rel,4)` @324..326, `_q(tpts,40)` @327, tpts>0 @328, `_q(lead.size,5)` @329, `_q(lead.nu,4)` @330, max `_q(w,2)` @331, max `_q(len,3)` @332, lead-suit one-hot @333+col (else rainbow: flag @1526, `x[18]=_q(win.u[0].c[0],12)` raw card @339), win==TRUMP @338, `_q(win high pos,12)` @339; bomb-win flag @1527 | :254-277 |
| [340,351) | per effective suit: `_q(count,10)` @340+col, void flag @345+col (cols 0..4); hand points `_q(v,60)` @350 | :278-286 |
| [351,379) | seats k=1..min(n,8)-1: relation one-hot @351+(k-1)*3+rel; landlord flag @371+k | :287-291 |
| [379,440) | if ff: open friend cards `_q(fskip+1,2)` @379+slot; "I hold it" @437; fskip==0 @438; `_q(open_calls,2)` @439 | :292-302 |
| [440,454) | **tier≥2** score: `_q(attack_points,need)` @440, own @441, others @442, hidden @443 (all `/need`); 10 level-boundary flags @444..453 (`v>=line && v>0`; line = `need*i//4` i≤4, `need+(free-need)*(i-4)//2` i=5..6, `free+step*(i-6)//2` i≥7) | :304-330 |
| [454,547) | **tier≥3**: voids @454+(k-1)*5+col (k=1..min(n,8)-1); if seat==**burier**: kitty `_q(kitty,2)` @489+slot | :332-341 |
| [547,772) | **tier≥4**: unseen thermo 3×58 @[547,721); nopair @721+(k-1)*5+col; per-suit unseen `_q(v,12)` @756+col, ==0 flag @761+col, own-unbeatable `_q(v,3)` @766+col; unseen points `_q(v,50*d)` @771 | :343-368 |
| [772,1352) | **tier≥5**: per next player k=1..min(n,6)-1, 116 bytes each: `by[s]` `_q(by,2)` @+0..57, `known[s]` `_q(known,2)` @+58..115 | :370-379 |
| [1352,1484) | **format-4 block**: `_house` 10 bytes @1352..1361 (named/2 if ff, ksize/10, power, throw_penalty, bonus&&ff, uncapped, single_join&&ff, friend_cards==1&&ff, rank==13, first_bidder); @1362..1367 always 0; fourth-copy hand flags @1368..1425; fourth-copy unseen flags (tier≥4) @1426..1483 | :381-385, `_house` :110-122 |
| [1484,1540) | `_table` 56 bytes (unusual tables/rules; writes indices 0..41 only — :143-200); **index 42 @1526** = rainbow-lead flag, **index 43 @1527** = bomb-win flag (written earlier, :268-276) | :387-389 |
| [1540,1556) | FAR (only if n>8): relation-distance `_q(k-7,4)` @1540..1542 (overwrite), landlord flag @1543, voids `+= 12` (ONE//8) @1544+col (tier≥3), nopair `+= 12` @1549+col (tier≥4) | :391-402 |
| [1556,1730) | 3×58: `_beyond` hand (d>4) @1556..1613; `_beyond` unseen (d>4, tier≥4) @1614..1671; `_missing` @1672..1729 | :403-407 |

**PLAY_ACTION (270)** — `encode_play` (features.pyx:415-494): thermo of played cards [0,174) (:435); per-suit used `_q(used,4)` @174+col and remaining `_q(hand-used,10)` @179+col (:442-449); scalars @184..203: `_q(p.n,5)` @184, `_q(pts,20)` @185, pts>0 @186, suits>1 @187, `_q(split,2)` @188, `_q(emptied,2)` @189, `_q(trumps,4)` @190, `_q(big,12)` @191; **leading**: safe @192 (`(f.suit!=RAINBOW && free_suit[f.suit]) || beatable(T,unseen,f)<0`, :463), nu>1 @193, nu>1&&!safe @194, `_q(wide,2)` @195, `_q(long,3)` @196, suit==TRUMP @197; **following**: win @198, trump-overruff win @199, win&&last @200, points-to @201 (`_q(pts,20)` if win or relation==0), points-against @202, holds-up @203 (`beatable(T,unseen,out)<0`, :480); **format-4** `_fourth` flags @[204,262) (:436); **format-5 extra** @[262,270): bomb @262, bomb-win @263, rainbow-lead @264, `_q(counts-4,4)` max @265 (d>4), `_q(p.n-12,12)` @266 (d>4, p.n>12), jack @267, last-card jack @268 (:481-494).

**SETUP_DIM (695)** — `_encode_setup` (features.pyx:516-574) + option encoders: hand thermo under (hypothetical) trump [0,174); 30 scalars @174..203 (rank one-hot @174+rank, no-trump @187, n one-hot @188+(n-4) if n≤8, d one-hot @193+(d-2) if 2≤d≤4, ff @196, `_q(hn,25)` @197, phase DRAW/BURY/CALL @198/199/200, open_seat @201, seat==landlord @202, landlord's-partner @203); per-suit count/pairs/runs/void @204..223 + hand points `_q(v,60)` @224; @225..233 zero; **bid options** @234..243 (encode_bid :588-600); **bury** @244..365 (encode_bury :610-620); **call** @366..432 (encode_call :631-638); **format-4** @433..514: `_house` 10 @433..442, bidding flags 10 @443..452 (`bidding==1/2`, `joker_bids==1/2/3`, `reinforce==1/2`, `kitty_bid==1`, `friend_cards==2/3 && ff`, :522-531), @453..456 zero, fourth-copy hand @457..514; **format-5** @515..694: `_table` 56 @515..570, STEAL flag @571, BURY&&seat!=landlord @572, call skip>3 `_q(skip-3,4)` @573, @574..578 zero, `_beyond` hand (d>4) @579..636, `_missing` @637..694 (:533-539).

**BELIEF (348)** — `encode_holders` (features.pyx:497-511): `x[V.slot[c]*6 + k-1] = max(0, hand[s][c]-known[s][c])` for k=1..min(n,6)-1; kitty at `+5` if seat != burier. Training target only, never an input.

## 4. What changed OLD → NEW in this path

**agent.pyx** (diff verified line-by-line):
1. **Net API re-plumbed, math unchanged**: OLD `net_begin/net_input(net,x,off,n,acc)/net_finish(net,acc,out)` single-row (O:net.pyx:48-91) → NEW `net_input(net,x,off,n,start,acc)` + batched `net_finish(net,acc,n,out)` (N:net.pyx:260-313, BATCH=16). `score_plays` rewritten from per-candidate eval (O:agent.pyx:285-295) to state-once + batched candidates (N:279-307); `_run` helper deleted (O:256-262); `_pick_setup` batched (N:338-347 vs O:325-327). Same `add_rows` summation tree → same float results.
2. **`outcome()` retargeted** (N:168-179 vs O:151-157): `half` = `R.S.need` (was `40*R.d` — equal under default rules since `need = step·2 = 40d`, game.pyx:93-95); levels **capped to ±5** and `fallen → -5` (was uncapped `R.delta/3`); points **clamped both sides** to ±1 (was lower-clamp only). Changes what the 3 heads mean (training targets), not the decision arithmetic.
3. **`choose_bid`**: `R.loose=False` during option generation (N:366-369; O:346 had none); `play_round` routes **STEAL** phase to `choose_bid` (N:703; O:642 DRAW only).
4. **`landlord` → `burier`** in `choose_bury`/`_rule_bury`/`encode_bury`/`unseen_cards`/tier-3 kitty block/`encode_holders`/`_deal_world` (N:agent.pyx:382,389; features.pyx:338,605,510; moves.pyx:79 — vs O:agent.pyx:359,366; O:features.pyx:210,413,340; O:moves.pyx:67). Matters only with the `steal` house rule.
5. **`choose_call` rewritten** (N:392-439 vs O:369-393): two-pass enumeration with `R.copies[c]` caps, `friend_cards==1` trump/rank options, early break; `call_ok` now enforces `friend_cards` rules (game.pyx:434-447). Option set **and order** changed → different tie-breaks.
6. **`MAXO` 64 → 224** (N:104 vs O:104); `Scratch.q` resized (N:129 vs O:113).
7. **`Player.choose` added** (N:935-968); `act` refactored (N:970-991 vs O:862-889).
8. **`run_rounds`**: house-rules columns (6+HOUSE=30), per-seat ranks, validation `4≤p≤16, 1≤d≤min(p,16), 0≤r≤13` (N:793-799,853-861 vs O:727-733,786-789); `SEATS=16` exported (N:764).
9. Rule-baseline tweaks (`_rule_play` uses `beatable`, `_rule_bid` uses `bid_rank`) — kind='rules' only, not the net path.
10. Search-only changes (`_deal_world` turned-cards, `R.n+2` loop, MAXDECK buffers) — **inert at worlds=0**.

**features/moves (in-old-range semantic changes):** n/d one-hot guards (N:features.pyx:240-243 vs O:126-127); tier-2 score normalized by `need` with need/free/step boundaries (N:317-329 vs O:195-201 — **byte-identical under default house rules**, verified: need=40d, free=60d, step=20d give the same thresholds 10d·i); seat loops capped at `min(n,8)` (N:287,334,347 vs O:165,206,219 — identical for n≤8); `unseen_cards` uses `R.copies[c]` not `R.d` (N:moves.pyx:76 vs O:64 — differs only with `lowest`/`no_small`/`no_big`); `encode_play` safe-flags via whole-format `beatable()` (N:463,480 vs O:297-303,320-325 — equivalent for non-rainbow standard rules); rainbow-lead/bomb flags written @1526/1527 and `x[18]` raw-card (N:268-276); `encode_bid` trump from `bid_rank(top.seat)` + `Policy` (N:584-585 vs O:393); `encode_call` skip>3 → @573, called capped at 3 (N:629-638 vs O:437-443). **Net effect (matches features.pxd:10-12 comment): with default house rules, 4-8 players, 2-4 decks, bytes [0,1352)/[0,204)/[0,433) are byte-identical OLD vs NEW** — so format-3/4 models zero-padded by `add_inputs` (N:model.py:34-51, slice mapping `_blocks` :22-27: old state [0,1352)→new [0,1352), old action [0,204)→new [1730,1934), old setup [0,433)→new [0,433); new rows zero) produce identical outputs.

## 5. Agent constructor parameters (N:agent.pyx:724-761)

`Agent(kind="net", play=None, setup=None, tier=4, eps=0, goal=(1/3,1/3,1/3), worlds=0, width=5, slot=-1, depth=0, belief=None)`

| Param | Meaning | Matters at worlds=0? |
|---|---|---|
| `kind` | 'net'/'random'/'rules' (`:727`) | yes (net path assumed here) |
| `play`/`setup` | the two value nets; dims validated `:739-744` | yes |
| `tier` | 1..5 information tier; gates feature blocks (features.pyx:3-12) **and** move generation (`play_moves(...,tier,...)`, moves.pyx:678) and `unseen_cards`/`others_void` | **yes** |
| `eps` | probability of a uniformly random action, per decision, play **and** setup (`:317`, `:351`) | **yes** (0 → deterministic) |
| `goal` | `(g_win, g_levels, g_points)` weights in `_value` (`:182-183`, assigned `:757` as float32) | **yes** |
| `worlds` | sampled deals per decision; `>0` requires tier≥4 and kind='net' (`:732-735`) | no — must be 0; gates `search` (`:320-321`, `:929-930`) |
| `width`/`depth` | search breadth / ownchoices looked ahead | no — used only inside `search` (`:639`, `:654-682`) |
| `belief` | belief net (input 1730, output 348) | no — used only by search/`sample_deal` |
| `slot` | learner slot for training tapes | no — only with tapes (`run_rounds` caps>0) |

`Model.agent(search=False)` (N:model.py:84-98) maps a loaded .npz to `Agent("net", Net(play), Net(setup), tier, eps, goal, worlds=0, width, depth, belief=None, slot)` — this is the browser configuration. Bundled models: all format 5, tiers 1/2/3/4/4/5, `worlds` 0/0/0/0/24/100 (level5/6 need `search=False` for browser use).

## 6. Randomness & reproducibility

**RNG = splitmix64** (N:game.pyx:41-55; identical O:game.pyx:34-48), all uint64 wraparound:
```
rnd():      s += 0x9E3779B97F4A7C15; z = s;
            z = (z ^ (z>>30)) * 0xBF58476D1CE4E5B9;
            z = (z ^ (z>>27)) * 0x94D049BB133111EB;  return z ^ (z>>31)
rnd_below(n): ((rnd() >> 32) * n) >> 32          # uniform in [0,n)
rnd_unit():   (rnd() >> 11) * (1.0 / 2**53)       # uniform double in [0,1)
```
**Two independent RNG streams:** the **deal** RNG (shuffle/starter/kitty/redeals — `round_init`/`round_draw`/`apply_bid`) seeded per game: `run_rounds` `deal.s = games[i,5]` (N:agent.pyx:858), `Table.__init__` `seed & (2**64-1)` or `secrets.randbits(63)` (N:game.pyx:803); and the **decision** RNG `g`: `run_rounds` `g.s = seed` once for the whole batch, shared sequentially across all games/agents (N:agent.pyx:849); `Player` `seed & (2**63-1)` or `secrets.randbits(63)` if None (N:agent.pyx:902; O:829 identical).

**Exact draw consumption per decision (net kind, worlds=0):** play: none if `M.n==1`; else 1 draw `rnd_unit` for the eps check **only if eps>0** (short-circuit `A.eps > 0 &&`), plus 1 draw `rnd_below(n)` if exploring; setup: same after the `n==1` early return (RANDOM kind additionally draws n `rnd_unit` for scoring). Tape sampling draws 1 more `rnd_unit` only when a deals-tape is active and slot≥0 (`:325`). **With eps=0, worlds=0, kind='net', no tapes: zero draws → decisions are a pure deterministic function of (Round state, tier, weights, goal)** — verified empirically (different Player seeds → identical choices) and by splitmix64 replication predicting eps=1 choices 8/8. `secrets.randbits` (OS entropy) is the only unseeded source; always pass an explicit seed for reproducibility. Note `_argmax` itself never uses the RNG (N:agent.pyx:264-269).

## 7. What `worlds=0` disables

`search()` is skipped in `choose_play` (N:agent.pyx:320-321) and `Player.rank_plays` (`:929-930`); consequently the belief net (`:641-643`), `width`, `depth`, deal sampling (`_deal_world`), and the search prior-blending (`:676`) never run. Constructor rejects `worlds>0` with tier<4 or non-net kind (`:732-735`). Everything in §1 remains fully active: candidate generation, both value nets, goal-weighted argmax, eps exploration.

---

**Porting checklist (TS):** ① splitmix64 exactly as §6 (uint64 via BigInt or two-uint32); ② encoders byte-for-byte per §3 tables incl. `_q` saturating arithmetic and the View relabelling; ③ `play_moves` candidate **order** (tie-breaks depend on it); ④ MLP with byte/100 inputs, ReLU hidden, linear 3-head, float32 (`Math.fround`) if tie-exactness matters; ⑤ `q = goal·out` left-to-right float32; first-index strict-> argmax; ⑥ eps gate consuming RNG only when eps>0; ⑦ play net input = `[state|action]` (2000), setup net = 695-byte vectors, belief net unused; ⑧ format-3/4 .npz first layers zero-padded per `add_inputs` slice mapping; weights float16→float32.