# Shengji-Bot format-5 port — exact specification

**Sources:** NEW = `C:\Users\cael\AppData\Local\Temp\Shengji-Bot-new`, OLD = `C:\Users\cael\AppData\Local\Temp\Shengji-Bot`. All citations are `file:line` in the NEW clone unless marked OLD. Server enum names/defaults were verified against rbtying/shengji rev `71f8d43` (`core/src/settings.rs` `PropagatedState`, `mechanics/src/{bidding,trick,scoring,deck}.rs`), the same rev pinned in `tools/oracle/Cargo.toml:13-14`.

## 0. Constants (NEW `shengji_bot/engine/features.pxd:6-24`, `rules.pxd:3-16`, `moves.pxd:7`, `game.pxd:6-12,30`)

```
ONE=100  SLOTS=58  MEMORY=5  NEAR=8  TABLE=56  FAR=16  HOLDERS=MEMORY+1=6  BELIEF=SLOTS*HOLDERS=348
NCARD=54  SMALL_JOKER=52  BIG_JOKER=53  TRUMP=4  NES=5  RAINBOW=5
MAXD=16  MAXN=16  MAXI=18  MAXT=16  MAXU=32  MAXP=64  MAXC=160
PROTECT_LONGER=1  PROTECT_TRACTORS=2  PROTECT_BOTH=3  PROTECT_ALL=4   (rules.pxd:25-29)
Phases: DRAW=0 BURY=1 CALL=2 PLAY=3 DONE=4 STEAL=5 ;  HOUSE=30
PLAY_STATE_3=1352  PLAY_ACTION_3=204  SETUP_DIM_3=433
PLAY_STATE_4 = 1352+16+2*58   = 1484
PLAY_ACTION_4 = 204+58        = 262
SETUP_DIM_4  = 433+24+58      = 515
PLAY_STATE  = 1484+56+16+3*58 = 1730
PLAY_ACTION = 262+8           = 270
SETUP_DIM   = 515+56+8+2*58   = 695
```
Format 4 appended `16+2*SLOTS` / `SLOTS` / `24+SLOTS` to state/action/setup; format 5 appended `TABLE+FAR+3*SLOTS` / `8` / `TABLE+8+2*SLOTS`. Old bytes keep their offsets; new blocks sit at the end of each part (`features.pxd:12-14` comment; `model.py:23-52` `_blocks`/`add_inputs` zero-pad old first-layer weights into the leading slices). `OLD_DIMS` (`features.pyx:646-649`): format 3 → (1352, 204, 433), format 4 → (1484, 262, 515). Network inputs (`model.py:18`): play net = concat(play_state[1730], play_action[270]) = 2000 inputs (action byte `i` = input `1730+i`); setup net = 695; belief net = play_state, target BELIEF=348.

**Scalar helpers** (`features.pyx:54-62`): `_q(num,den)` = `(num*100 + den//2) // den` with C truncation-toward-zero, clamped to `[0,250]`; `_flag(b)` = `ONE` if b else `0`. **`_make_view`** (`features.pyx:64-93`): per plain suit `s`, `len[s]` = hand cards of suit `s` excluding rank `T.rank`, and `len[T.suit]=1000`; stable insertion-sort suits by `len` descending → `order`; `col[order[i]]=i`. For `c<52`: `V.slot[c] = 52+col[c//13]` if `c%13==T.rank` else `col[c//13]*13 + c%13`; `V.slot[52]=56`, `V.slot[53]=57`. `V.suit[TRUMP]=0`; `V.suit[s]=col[s]+(1 if T.suit<0 else 0)` for `s<4` (so column 0 is always trump; with a trump suit plain suits are columns 1..3, without one 1..4). **`_thermo(V,counts,planes,x)`** (`95-101`): for each card `c`, for `k < min(planes,counts[c])`: `x[k*58 + V.slot[c]] = ONE`. **`_fourth`** (`103-108`): `counts[c]>3 → x[V.slot[c]]=ONE`. **`_beyond`** (`125-131`): `counts[c]>4 → x[V.slot[c]]=_q(counts[c]-4,4)`. **`_missing`** (`133-140`): no-op if `R.ncards==54*R.d`; else `R.copies[c]<R.d → x[V.slot[c]]=_q(R.d-R.copies[c], R.d)`.

---

## A1. Candidate move generation — `engine/moves.pyx` NEW vs OLD

Entry point: `candidates(Table, tier=5)` (NEW `moves.pyx:686-692`) → `play_moves(cache,R,seat,tier,M)` (`678-683`): `R.played==0` → `_lead_moves` (`389-436`), else `_follow_moves` (`630-675`). Results are deduped by hash in `_add` (`55-69`; `_mix` `48-53`), capped at `MAXC=160`, empty plays rejected. Agent usage: `agent.pyx:283` (`play_moves`), `:296` (`encode_state` once), `:302` (`encode_play` per candidate).

**Function inventory (NEW `moves.pyx`):** `_mix:48, _add:55, unseen_cards:72, others_void:88, Pool:100, _greedy:107, _every:128, _fill:143, Enum:232, _emit:246, _tuples:260, _chains:282, _meet:311, _push:333, _runs:340, _rainbow_leads:353 (NEW), _lead_moves:389, _take_run:441, _cheapest_overruff:458, Ranks:503 (NEW), _answer_ranks:513 (NEW), _answer_rainbow:545 (NEW), _keep_legal:571 (NEW), _find_legal:581 (NEW), _follow_suit:601 (NEW), _follow_moves:630, play_moves:678, candidates:686`. `_fill` (`143-230`), `_greedy`, `_every`, `_emit`, `_take_run`, `_cheapest_overruff`, `others_void` are unchanged from OLD.

**What changed (NEW line → OLD line):**

1. **Knowledge (`unseen_cards`, NEW `72-85` vs OLD `60-73`):** `:76` `out[c] = R.copies[c] - R.hand[seat][c]` (OLD `:64` used `R.d` — format 5 decks may have cards removed via `lowest`/`no_small`/`no_big`/kitty-size); `:79` kitty subtracted when `seat == R.burier` (OLD `:67` `R.landlord` — kitty theft makes the burier ≠ landlord).
2. **`Enum` struct `:232-245`:** new field `bint whole` (`:236`) — "use only whole piles, where longer tuples are protected".
3. **`_tuples` `:273`:** accept pile if `E.cnt[at]==w or (E.cnt[at]>w and not E.whole)` (OLD `:260` `E.cnt[at]>=w`).
4. **`_chains` `:288`:** `_tuples(E, MAXD+1, 0, 0)` (OLD `:275` hard-coded `5` = old MAXD+1; MAXD is now 16); `:298` reject if `E.cnt[at]<w or (E.whole and E.cnt[at]>w)` (OLD `:285` only `<w`).
5. **`_meet` `:311-328`:** new parameter `bint whole` before `Moves* M`; stored at `:321`. Two passes as before (step +1 weakest-first capped at `start+room//2`, step −1 strongest-first capped at `start+room`), node cap 4000 (`:263`,`:285`).
6. **`_runs` `:340-350`:** `:343` adds guard `M.n >= MAXC-64` ("leave room for all groups of a hand"); `:346` emit when `len >= 1 + T.P.length` (OLD `:331` `len >= 1`) — tractor minimum length is now policy `P.length = tractor_length-2` (default 0 ⇒ same as OLD; `tractor_length=1` ⇒ `P.length=-1` ⇒ every prefix emitted; `3` ⇒ `len>=2`).
7. **NEW `_rainbow_leads` `:353-386`**, called first in `_lead_moves` `:399-400` when `T.P.rainbow>0`. For each rank `r` in 0..12: builds `every` (all copies of rank `r` in the 4 suits) and `few` (one per suit present, plus extra copies while `few.n < T.P.rainbow`); if `every.n >= T.P.rainbow` and `format_from_play(T,&every,&f)` yields `f.suit==RAINBOW` (`:376`), adds `every` and `few`; if `beatable(T,unseen,&f)<0` the rank is "sure" and its cards accumulate into `safe`, added once if `sure>1` (`:385-386`).
8. **`_lead_moves` `:389-436`:** throw logic (`:405-423`) unchanged from OLD `:354-370` (safe units via `others_void`/`unit_beatable` on `unseen`; whole-plain-suit gamble if `es!=TRUMP and total<=10`). Width loops changed: `:424-426` `top = max(cnt[i])` over the effective suit; `:427` runs `for w in range(top, max(1, 1+T.P.width), -1)` (OLD `:371` `range(R.d,1,-1)`); `:431` plain groups `for w in range(top, 0, -1)` (OLD `:375` `range(R.d,0,-1)`). `P.width = tractor_width-2`.
9. **`_follow_moves` `:630-675`:** new `:637-639` — rainbow lead → `_answer_rainbow` and return. New `:640-647` — bombs: if `T.P.bombs and need>=4`, for every card `c` with `R.hand[seat][c]>=need`, candidate = `need` copies of `c`, added iff `is_legal_follow(...)`. `:658` — when `have>need` and `need>1`, delegates to NEW `_follow_suit` (OLD `:464` called `_meet(..., binding_req(...), need, 64, M)` directly). `:670` — trump-ruff `_meet(T,TRUMP,cnt,&requirements(cache,T,f).r[0],need,48,False,M)` (OLD `:476` `requirements(cache,f)` without `T`, no `whole` arg). Rest (`:648-675`) matches OLD `:454-481`.
10. **NEW `_follow_suit` `:601-627`** (protect-policy-aware following when `have>need>1`): `protect` not in `{PROTECT_ALL=4, PROTECT_LONGER=1, PROTECT_BOTH=3}` → single `_meet(T,f.suit,cnt,binding_req(...),f.size,64,False,M)` (`:609-611`; covers `none=0` and `tractors=2`, the latter via policy-aware `requirements`). `protect==PROTECT_ALL` → `r=&requirements(cache,T,f).r[0]`; if `can_match(T,f.suit,cnt,r)` → `_meet(...,r,f.size,48,False,M)`; then `_fill` over the whole led-suit pool (`:616-621`). Else (`PROTECT_LONGER`/`PROTECT_BOTH`) → `_meet(whole_req(...),48,True)`, `_meet(binding_req(...),48,False)`, `_fill(pool)`, then `_keep_legal` (filter all candidates through `is_legal_follow`, `:571-578`); if none survive, `_find_legal` (`:581-598`, first legal follow-suit combination) (`:622-627`).
11. **NEW rainbow answering:** `Ranks` struct `:503-510`; `_answer_ranks` `:513-542` (assign ranks to the lead's units: `E.have[r]` = hand copies of rank `r` summed over suits for `c<SMALL_JOKER`; recursive over units `k`, node cap 4000; emission `:520-532` orders cards rank-by-rank, plain suits first, trumps last); `_answer_rainbow` `:545-568` — if `!rainbow_fits(R.hand[seat],&R.lead)`, just `_fill` discards of `R.lead.size` from the whole hand; else two passes (`step=+1, cap=32` then `step=-1, cap=64`).

**Legality changes in `rules.pyx` that these depend on:** `trump_init` now takes `Policy* P` (`rules.pyx:40-88`; `Policy` = `{protect, throw_win, width, length, bombs, rainbow}`, `rules.pxd:19-24`); `format_from_play` (`292-306`) falls back to `_rainbow_format` (`257-290`: per rank, ≥4 effective suits and `count>=P.rainbow`, unit `w=count, len=1`) when suits are mixed and `P.rainbow>0`; `is_legal_lead` (`755-763`) allows multi-suit leads only as valid rainbows; `is_legal_follow` (`726-753`) handles RAINBOW (`rainbow_fits(play) or !rainbow_fits(hand)`), bombs (`is_bomb` `692-700`: `P.bombs && p.n>=4 &&` all cards identical; allowed if `P.bombs==1` or bomb suit == led suit or TRUMP or player void in led suit), and protect policies (`PROTECT_ALL` → any follow; `PROTECT_LONGER/BOTH` → `_protected_ok` `662-679`; else `can_match` `608-610` with `binding_req` `612-630`); `requirements(cache,T,f)` (`480-503`) is policy-aware (`tractors_only` when protect∈{2,3}); `whole_req` (`632-644`) new; `beats` (`974-1073`) handles bombs (`:990-1008`) and `throw_win` via `_defeats` (`796-816`) / `_group_done` (`818-824`); `beatable` (`1092-1114`) new (used for "safe throw" tests).

---

## A2. Action-encoding layouts

### `encode_play` — 270 bytes (NEW `features.pyx:415-495`; OLD `:254-325` wrote only bytes 0..203)

`memset(x,0,270)` (`:425`); `extra = x + PLAY_ACTION_4 = x+262` (`:419`). Counts per card `counts[c]`, per effective suit `used[es]`, `pts`, `big=max T.pos[c]`, `trumps` accumulated at `:428-434`.

| Bytes | Meaning | Source |
|---|---|---|
| 0..57, 58..115, 116..173 | 3 thermal planes of the played cards: plane `k` at `[k*58,(k+1)*58)`, `x[k*58+V.slot[c]]=ONE` for `k<min(3,counts[c])` | `_thermo` `:435` |
| 174..178 | per effective-suit column `col=V.suit[es]` (0..4): `_q(used[es],4)`, written only if `used[es]>0` | `:442-445` |
| 179..183 | `x[5+col] = _q(suit_counts(hand,es)-used[es], 10)` (cards of that suit left in hand), only if `used[es]>0` | `:446-447` |
| 184..191 | scalars `x[0..7]`: `_q(p.n,5)`, `_q(pts,20)`, `flag(pts>0)`, `flag(suits>1)`, `_q(split,2)` (pair broken but partly kept, `:438-441`), `_q(emptied,2)` (suits emptied), `_q(trumps,4)`, `_q(big,12)` | `:449-457` |
| 192..197 | **lead only** (`R.played==0`): `x[8]=flag(safe)`, `x[9]=flag(f.nu>1)`, `x[10]=flag(f.nu>1 && !safe)`, `x[11]=_q(wide,2)`, `x[12]=_q(long_,3)`, `x[13]=flag(f.suit==TRUMP)`; `f=format_from_play(T,p)`; `safe = ((f.suit!=RAINBOW && C.free_suit[f.suit]) \|\| _holds_up(T,C.unseen,&f))` where `_holds_up = beatable(T,unseen,f)<0` (`:410-413`); zero when following | `:458-469` |
| 198..203 | **follow only**: `x[14]=flag(win)`, `x[15]=flag(win && T.es[p.c[0]]==TRUMP && R.lead.suit!=TRUMP)`, `x[16]=flag(win && R.played==R.n-1)`, `x[17]=_q(pts,20)` if `win \|\| _relation(R,seat,R.winner)==0` else 0, `x[18]=_q(pts,20)` if `!win && rel==1` else 0, `x[19]=flag(_holds_up(T,C.unseen,&out))` if `win` (else 0); `win=beats(T,&R.lead,&R.win,p,&out)`; zero when leading | `:470-480` |
| 204..261 | **format-4 addition (58):** `_fourth` plane of the played cards: `x[204+V.slot[c]]=ONE` if `counts[c]>3` | `:436` |
| 262 | **format-5 `extra[0]`:** `ONE` if `T.P.bombs && is_bomb(T,p)` | `:482-483` |
| 263 | `extra[1]`: `flag(R.played>0 && win)` — written only inside the bomb branch | `:484` |
| 264 | `extra[2]`: `flag(R.played==0 && f.suit==RAINBOW)` (short-circuit: `f` read only when leading) | `:485` |
| 265 | `extra[3]`: `max over c of _q(counts[c]-4,4)` for `counts[c]>4` — only if `R.d>4` | `:486-489` |
| 266 | `extra[4]`: `_q(p.n-12,12)` if `p.n>12` — only if `R.d>4` | `:490-491` |
| 267 | `extra[5]`: `ONE` if `R.H.jacks && R.rank==9 && p.n==1 && p.c[0]<52 && p.c[0]%13==9` (lone plain-suit jack at rank jack) | `:492-493` |
| 268 | `extra[6]`: `flag(R.hn[seat]==1)` — written only inside the jacks branch | `:494` |
| 269 | `extra[7]`: **never written — always 0** | — |

Bytes 192..197 are zero when following; 198..203 zero when leading. OLD differences: no bytes 204..269; "safe" was computed with a `unit_beatable` loop over `C.unseen` in the led suit (OLD `:297-303`) and over `out.suit` for `x[19]` (OLD `:320-325`).

### Setup encoders within SETUP_DIM = 695

All three start with `memset(x,0,695)` and share **`_encode_setup`** (NEW `features.pyx:516-574`; OLD `:346-384` wrote only bytes 0..224 of this):

**Shared block:**
- **0..173**: `_thermo(V, R.hand[seat], 3, x)` — 3 planes of the hand (`:540`).
- **174..203** (base = 174, `:541`): `174+T.rank = ONE` (`:542`); `187 = flag(T.suit<0)` (`:543`) — note rank 13 also writes byte 187 at `:542` and is then overwritten by `:543` (rank-13 always has `T.suit<0`, so byte 187 = ONE); `188..192`: `ONE` at `174+14+R.n-4` **only if `R.n<=8`** (`:544-545`); `193..195`: `ONE` at `174+19+R.d-2` **only if `2<=R.d<=4`** (`:546-547`) — OLD wrote both unconditionally (OLD `:355-356`); `196=flag(R.ff)`; `197=_q(R.hn[seat],25)`; `198=flag(phase==DRAW)`, `199=flag(BURY)`, `200=flag(CALL)`; `201=flag(R.open_seat)`; `202=flag(seat==R.landlord)`; `203=flag(R.landlord>=0 && seat!=R.landlord && !R.ff && (seat-R.landlord)%2==0)` (`:548-556`).
- **204..224** (after `x+=30`, `:557`): per column `col=V.suit[es]`: `204+col=_q(v,10)` (suit size), `209+col=_q(pairs,4)` (ranks with count>1), `214+col=_q(runs,2)` (pairs with a paired successor), `219+col=flag(v==0)` (`:558-570`); `224=_q(hand point total,60)` (`:571-574`). **Bytes 225..233 are always 0.**
- **433..442** (`last=x+SETUP_DIM_3`, `:520`): `_house(R,last)` (`:521`) — 10 bytes: `+0=_q(named,2)` if `R.ff` else 0 (`named = H.friends ? H.friends : friends(R.n)`, `friends(n)=n//2-1`, `game.pyx:60-61`); `+1=_q(R.ksize,10)`; `+2=flag(power)`; `+3=flag(throw_penalty)`; `+4=flag(bonus && R.ff)`; `+5=flag(uncapped)`; `+6=flag(single_join && R.ff)`; `+7=flag(friend_cards==1 && R.ff)`; `+8=flag(R.rank==13)`; `+9=flag(first_bidder)` (`_house` `:110-122`).
- **443..452** (`:522-531`): `443=flag(bidding==1)`, `444=flag(bidding==2)`, `445=flag(joker_bids==1)`, `446=flag(joker_bids==2)`, `447=flag(joker_bids==3)`, `448=flag(reinforce==1)`, `449=flag(reinforce==2)`, `450=flag(kitty_bid==1)`, `451=flag(friend_cards==2 && R.ff)`, `452=flag(friend_cards==3 && R.ff)`. **453..456 always 0.**
- **457..514** (`:532`): `_fourth(V, R.hand[seat], last+24)` — fourth-copies plane of the hand (58 bytes). *(This whole 433..514 range is the format-4 addition: 24 + 58 = 82 bytes.)*
- **515..570** (`last=x+SETUP_DIM_4=x+515`, `:533-534`): `_table(R,seat,last)` — 56-byte block, only indices 0..41 ever written (`:143-200`): `0=ONE` if `n>8`, `1=_q(n-8,4)` if `n>8`; `2=flag(d==1)`; `3=ONE`,`4=_q(d-4,4)` if `d>4`; `5=_q(named-3,4)` if `ff && named>3`; `6=flag(ksize==0)`; `7=_q(ksize-20,10)` if `ksize>20`; `8..11`: `ONE` at `7+protect` if `protect!=0`; `12..13`: `ONE` at `11+throw_win` if `throw_win!=0`; `14=_q(width,2)`,`15=flag(width<0)` if `width!=0`; `16=_q(length,2)`,`17=flag(length<0)` if `length!=0`; `18..19`: `ONE` at `17+bombs` if `bombs!=0`; `20=ONE`,`21=_q(rainbow-4,4)` if `rainbow!=0`; `22=ONE`,`23=flag(rank==9)` if `jacks`; if `steal`: `24=ONE`,`25=flag(burier!=landlord)`,`26=flag(burier==seat && seat!=landlord)`,`27=flag(burier!=landlord && !ff && (burier-landlord)%2==0)`; if `S.step != 20*d`: `28=_q(S.step-20d,20d)`,`29=_q(20d-S.step,20d)`,`30=_q(S.need,max(1,R.total))`; `31=_q(turnover,2)`,`32=flag(turnover<0)` if `turnover!=0`; `33=_q(deadzone,2)`,`34=flag(deadzone<0)` if `deadzone!=0`; `35=flag(S.even)`; if `copies[52]<d || copies[53]<d`: `36=_q(copies[52],d)`,`37=_q(copies[53],d)`,`38=ONE`; if `lowest[0]||lowest[1]`: `39=ONE`,`40=_q(54*d-ncards,54)`,`41=_q(100*d-total,100)`. Indices 42..55 (bytes 557..570) stay 0 in setup encoders.
- **571** (`:535`): `flag(phase==STEAL)`. **572** (`:536`): `flag(phase==BURY && seat!=R.landlord)`. **573**: written only by `encode_call` (see below). **574..578** always 0. **579..636** (`:537-538`): `_beyond(V, hand, last+TABLE+8)` — copies beyond the 4th, only if `R.d>4`. **637..694** (`:539`): `_missing(R,V,last+TABLE+8+SLOTS)` — cards removed from the decks. *(515..694 is the format-5 addition: 56+8+58+58 = 180 bytes.)*

**`encode_bid`** (NEW `:577-600`; OLD `:386-408`): `top = b if b.count else &R.bid` (`:581`); builds a hypothetical trump via `trump_init(&T, bid_rank(R, top.seat if top.seat>=0 else seat), -1 if top.seat<0 or top.card>=52 else top.card//13, &R.H.P)` (`:584-585`; `bid_rank` = `R.ranks[seat] if R.open_seat else R.rank`, `game.pyx:186-189`; OLD `:393` used `R.rank` always and passed no policy); view from `R.hand[seat]`; then action bytes **234..243** (`:588` `x += 3*58+60`): `234=flag(b.count>0)`, `235=flag(top.seat<0)`, `236=_q(top.count,2)` if `top.seat>=0` else 0, and only if `top.seat>=0`: `237=flag(who==seat)`, `238=flag(who!=seat && !ff && (who-seat)%2==0)`, `239=flag(top.card==52)`, `240=flag(top.card>52)`, `241=flag(who==R.landlord)`; `242=_q(R.drawn, R.ncards-R.ksize)`, `243=flag(R.drawn==R.ncards-R.ksize)` (`:589-600`).

**`encode_bury`** (NEW `:603-620`; OLD `:411-428`): **`s = R.burier`** (`:605`; OLD `:413` used `R.landlord`); view and `_encode_setup` from `R.hand[s]`; action at **244** (`:610` `x += 3*58+70`): `244..301` one-hot `x[V.slot[card]]=ONE` (`:611`); `302..359` kitty contents `x[58+V.slot[c]]=_q(R.kitty[c],2)` for all `c` (`:612-613`); after `x+=2*58` → **360..365** (`:614`): `360=_q(R.ksize-R.buried,8)`, `361=_q(card_points(card),10)`, `362=flag(es==TRUMP)`, `363=flag(R.hand[s][card]>1)`, `364=_q(suit_counts(&R.T,R.hand[s],es,cnt),10)`, `365=_q(R.T.pos[card],12)` (`:615-620`).

**`encode_call`** (NEW `:623-638`; OLD `:431-443`): `s = R.landlord` (`:625`, unchanged); **if `skip>3`: byte `573 = _q(skip-3,4)`** (`:629-630`, = `x[SETUP_DIM_4+TABLE+2]`); action at **366** (`:631` `x += 3*58+70+2*58+6`): `366..423` one-hot `x[V.slot[card]]=ONE` (`:632`); `424..427`: `ONE` at `424+skip` **only if `skip<4`** (`:633-634`; OLD `:439` wrote it unconditionally); `428=_q(R.hand[s][card],2)` (`:635`); `429=flag(R.hand[s][card]>skip)` (`:636`); `430..432`: `flag(R.fcard[i]==card)` for `i < min(R.called,3)` (`:637-638`; OLD `:442` used uncapped `range(R.called)`).

*(Context — `encode_state` PLAY_STATE=1730 tail blocks, NEW `:224,268-276,381-407`: 1352..1361 `_house`; 1362..1367 zero; 1368..1425 `_fourth(hand)`; 1426..1483 `_fourth(unseen)` if tier≥4; 1484..1539 `_table` with bytes 1526/1527 (= table indices 42/43) doubling as rainbow-lead / bomb-winner flags; 1540..1555 FAR block (per seat beyond NEAR=8: `last[rel]=_q(k-7,4)`, `last[3]` landlord flag, `last[4+col]+=ONE//8` per void tier≥3, `last[9+col]+=ONE//8` per nopair tier≥4); 1556..1613 `_beyond(hand)` and 1614..1671 `_beyond(unseen)` if d>4; 1672..1729 `_missing`. Tier-1 one-hots for `n`/`d` are now guarded (`n<=8`, `2<=d<=4`, `:240-243`).)*

---

## B. HouseRules model and server-settings mapping

### B1. `shengji_bot/house.py` (NEW) — complete model

**`CHOICES`** (`house.py:14-39`; index = engine numbering, first = default):
```
bidding      ("joker","suit","longer")                    joker_bids ("two","all","all-but-one","never")
reinforce    ("same","overturn","match")                  kitty_bid  ("first","rank")
friend_cards ("plain","any","not-highest","no-points")    protect    ("none","longer","tractors","both","all")
throw_win    ("all","highest","longest")                  bombs      ("never","any","follow")
advance      ("last","points","free")                     last_rank  ("ace","no-trump")
```
`MATCH_ONLY = ("advance","last_rank")` (`:40`) — between-round rules, excluded from the engine row.

**`HouseRules` dataclass fields** (`:44-75`, declaration order = row order; defaults in parentheses):
`friends:int=0` (0 ⇒ half the players less one) · `kitty:int|None=None` (None ⇒ usual size) · `power:bool=False` · `throw_penalty:bool=False` · `bonus:bool=False` · `uncapped:bool=False` · `single_join:bool=False` · `first_bidder:bool=False` · `bidding:str="joker"` · `joker_bids:str="two"` · `reinforce:str="same"` · `kitty_bid:str="first"` · `friend_cards:str="plain"` · `protect:str="none"` · `throw_win:str="all"` · `tractor_width:int=2` · `tractor_length:int=2` · `bombs:str="never"` · `rainbow:int=0` (0 ⇒ never; else 4..64) · `jacks:bool=False` · `steal:bool=False` · `step:int=20` · `step_extra:int=0` · `turnover:int=2` · `deadzone:int=1` · `even_steps:bool=False` · `lowest:tuple[int,...]=()` · `no_small:int=0` · `no_big:int=0` · `advance:str="last"` · `last_rank:str="ace"`.

**Validation** `__post_init__` (`:77-94`): every CHOICES field must be in its tuple; lower bounds `friends≥0, tractor_width≥1, tractor_length≥1, step≥0, turnover≥1, deadzone≥0, no_small≥0, no_big≥0`, all ≤1000; `rainbow` if nonzero in 4..64; `kitty≥0` if not None; `max(tractor_width,tractor_length)≤64`, `|step_extra|≤10000`; `lowest` ≤16 entries, each rank 0..12, then sorted with zeros dropped.

**`row()`** (`:96-112`) → 30 ints (`COLUMNS=30`, `:179`, asserted == `HOUSE` at `game.pyx:774`): iterate dataclass fields in order, skip MATCH_ONLY; CHOICES fields → `CHOICES[name].index(value)`; `kitty` → `0 if None else kitty+1`; `lowest` → two ints `_pack(value[:8])`, `_pack(value[8:])` where `_pack(ranks)=sum(r << 4*i)` (`:175-176`, 4 bits per deck); every other field → `int(value) - int(default)` (so all defaults are 0). **`from_row`** (`:114-129`) is the exact inverse. **`trick_rules()`** (`:131-141`) = `(protect_idx, throw_win_idx, tractor_width-2, tractor_length-2, bombs_idx, rainbow)` = `row[13:19]`. **`parse()`** (`:143-174`) parses `'page'|'site'` plus `name=value` changes. **`PAGE = HouseRules()`** (`:177`); **`SITE = HouseRules(bonus=True, uncapped=True, last_rank="no-trump")`** (`:178`) — the online game's defaults.

**Engine side:** `House` struct (`game.pxd:33-46`, 30 fields in row order) filled by `read_house` (`game.pyx:726-772`): `row[0]`→`friends`, `row[1]`→`kitty` (clamped ≤30000; 0=usual), `row[2:8]`→`power,throw_penalty,bonus,uncapped,single_join,first_bidder`, `row[8:13]`→`bidding,joker_bids,reinforce,kitty_bid,friend_cards`, `row[13:19]`→`P.protect,P.throw_win,P.width,P.length,P.bombs,P.rainbow`, `row[19:26]`→`jacks,steal,step,step_extra,turnover,deadzone,even`, `row[26:30]`→`lowest[0],lowest[1],no_small,no_big`. Key semantics: deck construction and scoring scale in `_make_deck` (`game.pyx:71-139`: `S.step = d*(20+H.step)+H.step_extra`; `S.need = step*(2+turnover)`; `S.free = need+step*(1+deadzone)`; usual kitty size = `ncards % n`, adjusted to `n` if 0 and `+= n` if <5; explicit kitty removes low cards to deal evenly); `level_delta` (`:471-484`, capped to ±3 unless `uncapped`); kitty bonus in `_finish` (`:578-598`: `power` ? `kitty_points * 2^min(big,20)` : `kitty_points * 2*big`, `big` = largest last-trick unit `w*len`; `bonus&&ff&&defended` ⇒ +1 level if defenders `< nf+1`; `jacks` ⇒ defenders back to two when rank==9 and last trick won by a single jack); `throw_penalty` ⇒ 10-point fine per failed throw (`:518-544`); bidding policies in `_joker_minimum`/`_outbids`/`bid_options` (`:191-246`); `kitty_bid` in `_kitty_bid` (`:251-269`); `steal` in `_buried`/`_offer_kitty` (`:395-423`); `friend_cards` in `call_ok` (`:434-448`); `single_join` in `_end_trick` (`:612-647`).

### B2. HouseRules field → rbtying/shengji server setting (exact mapping)

Authoritative sources: `tests/test_site.py` `set_up()` (`:95-136`) with `ACTIONS` (`:31-54`) and `SWITCHES` (`:55-62`) — this is the code that configures the original server to match a `HouseRules` and then verifies whole rounds move-for-move; `tools/oracle/src/main.rs` (`rules()` `:77-104`, bid policies `:199-212`, `score()` `:225-236`); server enums/defaults from `core/src/settings.rs` (`PropagatedState`) and `mechanics/src/{bidding,trick,scoring,deck}.rs` at rev `71f8d43`.

| HouseRules field (row idx) | Server setting (PropagatedState field) | Exact value mapping |
|---|---|---|
| `friends` (0) | `game_mode` + `num_friends` | `ff=False` ⇒ `game_mode="Tractor"`; `ff=True` ⇒ `{"FindingFriends": {"num_friends": house.friends or None}}` (test_site:99-100). `friends=0` ⇒ `num_friends=null` (server default), which the engine models as `friends(n)=n//2-1` (`game.pyx:60-61`, used at `:286`). |
| — (table format) | `num_decks` | = `d` directly (test_site:101); engine allows 1..min(16, players) (`game.pyx:733-734`). |
| `kitty` (1) | `kitty_size: Option<usize>` | `None` ⇒ `null` (server default; engine "usual size" `_make_deck` `game.pyx:103-110`); `k` ⇒ `SetKittySize(k)` sent only when not None (test_site:111-112). Row value = 0 for None else `k+1` (house.py:106-107). |
| `lowest`, `no_small`, `no_big` (26-29) | `special_decks: Vec<Deck>` | Deck `i` (for `i < max(no_small,no_big,len(lowest))`): `{exclude_small_joker: i<no_small, exclude_big_joker: i<no_big, min: RANKS[lowest[i]] if i<len(lowest) else "2"}` (test_site:102-110). Server `Deck` = `{exclude_small_joker, exclude_big_joker, min: Number}`, default `{false,false,Two}` (`mechanics/src/deck.rs`). `lowest` packs 4 bits per deck into row[26],row[27]. |
| `bidding` (8) | `bid_policy` | `joker`(0)→`JokerOrGreaterLength` (server default), `suit`(1)→`JokerOrHigherSuit`, `longer`(2)→`GreaterLength` (test_site:32; main.rs:199-201). |
| `joker_bids` (9) | `joker_bid_policy` | `two`(0)→`BothTwoOrMore` (default), `all`(1)→`BothNumDecks`, `all-but-one`(2)→`LJNumDecksHJNumDecksLessOne`, `never`(3)→`Disabled` (test_site:33-36; main.rs:209-212). |
| `reinforce` (10) | `bid_reinforcement_policy` | `same`(0)→`ReinforceWhileWinning` (default), `overturn`(1)→`OverturnOrReinforceWhileWinning`, `match`(2)→`ReinforceWhileEquivalent` (test_site:37-40; main.rs:204-206). |
| `kitty_bid` (11) | `kitty_bid_policy` | `first`(0)→`FirstCard` (default), `rank`(1)→`FirstCardOfLevelOrHighest` (test_site:41). |
| `friend_cards` (12) | `friend_selection_policy` | `plain`(0)→`Unrestricted` (default), `any`(1)→`TrumpsIncluded`, `not-highest`(2)→`HighestCardNotAllowed`, `no-points`(3)→`PointCardNotAllowed` (test_site:42-45). |
| `protect` (13) | `trick_draw_policy` | `none`(0)→`NoProtections` (default), `longer`(1)→`LongerTuplesProtected`, `tractors`(2)→`OnlyDrawTractorOnTractor`, `both`(3)→`LongerTuplesProtectedAndOnlyDrawTractorOnTractor`, `all`(4)→`NoFormatBasedDraw` (test_site:46-50; main.rs:81-85). |
| `throw_win` (14) | `throw_evaluation_policy` | `all`(0)→`All` (default), `highest`(1)→`Highest`, `longest`(2)→`TrickUnitLength` (test_site:51; main.rs:88-90). |
| `tractor_width` (15) | `tractor_requirements.min_count` | `min_count = tractor_width` directly (test_site:118-119); engine row stores `tractor_width-2`, oracle reconstructs `2+row[15]` (main.rs:93). Server default `{min_count:2, min_length:2}`. |
| `tractor_length` (16) | `tractor_requirements.min_length` | `min_length = tractor_length` (test_site:118-119; main.rs:94 `2+row[16]`). |
| `bombs` (17) | `bomb_policy` | `never`(0)→`NoBombs` (default), `any`(1)→`AllowBombs`, `follow`(2)→`AllowBombsSuitFollowing` (test_site:52; main.rs:97-99). |
| `rainbow` (18) | `compound_formats.rainbows: Option<usize>` | `0` ⇒ `None` (disabled; `SetCompoundFormats` sent only if nonzero, test_site:120-121); `n>0` ⇒ `Some(n)` (main.rs:102). Server: "at least n cards, all same number, ≥4 distinct effective suits". |
| `jacks` (19) | `jack_variation: BackToTwoSetting` | `False`→`Disabled` (default), `True`→`SingleJack` (test_site:60); server applies only when landlord rank is Jack (`BackToTwoSetting::is_applicable`). |
| `steal` (20) | `kitty_theft_policy` | `False`→`NoKittyTheft` (default), `True`→`AllowKittyTheft` (test_site:61). |
| `step` (21) | `game_scoring_parameters.step_size_per_deck` | = `step` (server default 20) (test_site:123; main.rs:231). Engine: `S.step = d*(20+row[21]) + row[22]` (`game.pyx:93`). |
| `step_extra` (22) | `game_scoring_parameters.step_adjustments` | `{str(d): step_extra}` (test_site:124; main.rs:232); server default `{}`. |
| `turnover` (23) | `game_scoring_parameters.num_steps_to_non_landlord_turnover` | = `turnover` (server default 2) (test_site:125; main.rs:233). Engine: `S.need = step*(2+turnover)`. |
| `deadzone` (24) | `game_scoring_parameters.deadzone_size` | = `deadzone` (server default 1) (test_site:126; main.rs:234). Engine: `S.free = need + step*(1+deadzone)`. |
| `even_steps` (25) | `game_scoring_parameters.truncate_zero_crossing_window` | **inverted**: `truncate_zero_crossing_window = not even_steps` (test_site:127; main.rs:235 `v[4]==0`). Server default `true` ↔ `even_steps=False`. |
| `bonus` (4) | `game_scoring_parameters.bonus_level_policy` | `True`→`BonusLevelForSmallerLandlordTeam`, `False`→`NoBonusLevel` (test_site:128). **Server default is `BonusLevelForSmallerLandlordTeam`** — hence `SITE` sets `bonus=True`. |
| `power` (2) | `kitty_penalty` | `False`→`Times` (server default; kitty counts `2n`), `True`→`Power` (`2^n`) (test_site:56; engine `_finish` `game.pyx:585-587`). |
| `throw_penalty` (3) | `throw_penalty` | `False`→`None` (default), `True`→`TenPointsPerAttempt` (test_site:57). |
| `single_join` (6) | `multiple_join_policy` | `False`→`Unrestricted` (default), `True`→`NoDoubleJoin` (test_site:58). |
| `first_bidder` (7) | `first_landlord_selection_policy` | `False`→`ByWinningBid` (default), `True`→`ByFirstBid` (test_site:59). **Note:** this is *not* `game_start_policy` — see below. |
| `advance` (MATCH_ONLY) | `advancement_policy` | `last`(0)→`Unrestricted` (default), `points`(1)→`DefendPoints`, `free`(2)→`FullyUnrestricted` (test_site:53). Not in the engine row; used by `match.py`. |
| `last_rank` (MATCH_ONLY) | `max_rank: MaxRank` | `ace`→`"A"`, `no-trump`→`"NT"` (test_site:131). **Server default is `NoTrump`** — hence `SITE` sets `last_rank="no-trump"`. |
| `uncapped` (5) | **no server counterpart** | The server's `compute_level_deltas` never caps level deltas (`mechanics/src/scoring.rs`; its own test asserts `landlord_delta: 5`). The engine caps at ±3 unless `uncapped` (`game.pyx:483`). `SITE` therefore sets `uncapped=True`; `set_up` sends nothing for it. |

**Server settings with no HouseRules counterpart** (README:428 — "The online game's other settings only change what the screen shows"): `play_takeback_policy` (`AllowPlayTakeback` default / `NoPlayTakeback`) and `bid_takeback_policy` (`AllowBidTakeback` default / `NoBidTakeback`) — the engine always allows takebacks (`R.loose` only governs endless bid repetition, `game.pxd:64`); `game_start_policy` (`AllowAnyPlayer` default / `AllowLandlordOnly` — who may press StartGame; distinct from `first_landlord_selection_policy` above); `game_shadowing_policy`; `should_reveal_kitty_at_end_of_game`; `hide_landlord_points`; `hide_played_cards`; `hide_throw_halting_player` (the oracle hard-codes `hide_throw_halting_player: false`, main.rs:148); `landlord_emoji`; `game_visibility`; `chat_link`.

**PAGE vs SITE** (house.py:177-178): identical except `SITE` = `bonus=True` (server `bonus_level_policy` default), `uncapped=True` (server never caps), `last_rank="no-trump"` (server `max_rank` default `NoTrump`); all other server defaults coincide with PAGE defaults (`kitty_penalty=Times`, `throw_penalty=None`, `trick_draw_policy=NoProtections`, `throw_evaluation_policy=All`, `bomb_policy=NoBombs`, `tractor_requirements={2,2}`, `compound_formats.rainbows=None`, `bid_policy=JokerOrGreaterLength`, `joker_bid_policy=BothTwoOrMore`, `bid_reinforcement_policy=ReinforceWhileWinning`, `kitty_bid_policy=FirstCard`, `friend_selection_policy=Unrestricted`, `multiple_join_policy=Unrestricted`, `first_landlord_selection_policy=ByWinningBid`, `kitty_theft_policy=NoKittyTheft`, `jack_variation=Disabled`, `advancement_policy=Unrestricted`, `step_size_per_deck=20`, `step_adjustments={}`, `num_steps_to_non_landlord_turnover=2`, `deadzone_size=1`, `truncate_zero_crossing_window=true`).

---

**Porting notes:** (1) All feature vectors are `uint8`, zero-initialized over the full new dimension, then written as above — unwritten bytes (e.g. action byte 269, setup bytes 225..233/453..456/557..570/574..578) must stay 0. (2) `_q` uses C integer truncation; after clamping to `[0,250]` this matches `Math.trunc`-based division. (3) The play network input is `concat(state[1730], action[270])`; when loading format-3/4 `.npz` weights, copy old first-layer slices into the leading offsets of each part and zero-fill the appended blocks (`model.py:23-52`, `OLD_DIMS` `features.pyx:646-649`). (4) Candidate generation must reproduce the NEW `moves.pyx` exactly (including `_rainbow_leads`, `_answer_rainbow`, `_follow_suit`, bomb candidates, and the `whole` flag in `_meet`/`_tuples`/`_chains`), since `encode_play` is evaluated per candidate (`agent.pyx:283-302`).
