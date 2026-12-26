# Format-5 engine port — plan and status

Goal: run the six new Shengji-Bot levels (level1-6.npz, format 5, "Level 1
Novice" .. "Level 6 Grandmaster") in the browser as the site's base models,
replacing the hand-made server-side presets. Branch: `format5-port`.

## Status

- [x] Environment: new engine installed in `C:\Users\cael\AppData\Local\Temp\venv-sjb5`
      (pip install of `C:\Users\cael\AppData\Local\Temp\Shengji-Bot-new`); old
      format-3 engine still editable-installed at `...\Temp\Shengji-Bot`.
      New level files: `frontend/static/models/level1-6.npz` (also copied at
      `C:\Users\cael\AppData\Local\Temp\shengji-new-levels`).
- [x] `net.ts`: accepts formats 3/4/5, validates dims per format, and
      `padModelToCurrent()` ports model.py `add_inputs` (old first-layer rows
      keep their order at the start of each part's new block; added rows zero).
      Padding is EXPLICIT — the runtime must call it together with the encoder
      upgrade (see "Design decisions").
- [x] Net ground truth: `frontend/src/shengjiBot/testdata/gen_net5_gt.py`
      (run with the venv python) -> `format5_net.json`; `net5.test.ts` verifies
      all 6 new + 5 old models (layer shapes, params, forward outputs within
      float summation-order tolerance; worst abs diff ~9e-5). 12/12 pass.
- [ ] features.ts format-4 + format-5 blocks and the OLD->NEW corrections
- [ ] moves.ts candidate generation + action encoding upgrades
- [ ] rules.ts Policy / rainbow / bombs / protect upgrades
- [ ] round.ts RoundView extension (House, Scale, copies, burier, ranks, ...)
- [ ] agent.ts decision-flow upgrades (bid/bury/call, scoring, argmax, eps)
- [ ] Integration: six levels as base models, retire server presets, E2E
- [ ] Merge to master

## Authoritative analysis specs (read these first)

In `docs/format5/` (also backed up at `C:\Users\cael\AppData\Local\Temp\shport\`):

- `feat4.md` — format-4 feature blocks, byte offsets, View/suit relabelling,
  and 9 OLD->NEW behavioral corrections inside the format-3 slices.
- `feat5.md` — format-5 blocks: `_table` (56 bytes, fully specified with
  empirical checks), FAR (16), `_beyond` / `_missing` (3x58), action +8,
  setup +180, tier gates, and porter gotchas.
- `moves-house.md` — candidate generation changes (rainbow leads/answers,
  bombs, protect-aware `_follow_suit`, `whole` flag), full action-encoding
  layouts (270 play / 695 setup), and the authoritative HouseRules ->
  server-settings mapping (from tests/test_site.py + tools/oracle).
- `agent-policy.md` — decision flow (play/bid/bury/call), exact scoring
  (`q = goal . out`, strict-> first-index argmax, eps gate), full byte-layout
  tables for PLAY_STATE/PLAY_ACTION/SETUP_DIM, OLD->NEW changes, splitmix64
  RNG, and the worlds=0 configuration.

## Key facts

- Formats are strictly additive: format-4 and format-5 slices append after the
  format-3 slices within each part. Dims: format 3 = 1352/204/433, format 4 =
  1484/262/515, format 5 = 1730/270/695 (play_state/play_action/setup).
  Play net input = concat(state 1730, action 270) = 2000; setup net = 695;
  belief net input = 1730, target 348 (unused at worlds=0).
- Features are uint8 bytes, ONE=100 means 1.0; nets scale inputs by 1/100 and
  skip zero bytes. Hidden layers are ReLU (only positive units propagate),
  output layer linear, 3 heads (win, levels, points).
- On default house rules with 4-8 players and 2-4 decks, the NEW engine's
  format-3 byte regions are byte-identical to the OLD engine's (verified by
  the analysts) — old models zero-padded produce identical outputs.
- Scoring: `q_i = goal[0]*out[0] + goal[1]*out[1] + goal[2]*out[2]`
  (float32, left-to-right); choice = first-index strict-greater argmax;
  with probability eps a uniform random candidate instead (splitmix64 RNG;
  eps=0 => fully deterministic, zero RNG draws).
- Browser configuration = `Model.agent(search=False)`: worlds=0, belief
  unused, width/depth inert. Level 5 (worlds=24) and level 6 (worlds=100,
  belief net) therefore run network-only in the browser, weaker than in the
  reference engine (same caveat as before; the upload UI already warns).
- House rules: `house.py` HouseRules (30-row encoding, defaults are 0) maps
  authoritatively to the server's PropagatedState settings — see
  `moves-house.md` section B2. Server defaults equal house.py `SITE`
  (bonus=True, uncapped=True, last_rank="no-trump").

## Design decisions

1. `modelFromNpz` parses faithfully (no padding); `padModelToCurrent()` is
   applied by the runtime together with the encoder upgrade, so old tests
   stay green mid-port. When features.ts emits the format-5 layout, wire
   padding into every policy-construction path (runner, AiRunnerManager,
   upload benchmark).
2. Net outputs are compared with a small tolerance (float64 TS accumulation
   vs the engine's float32 vectorized summation order); feature bytes are
   compared byte-exact; agent decisions (argmax) are compared exactly.
3. Ground truth is dumped from the venv engine with seeded scripts kept in
   `frontend/src/shengjiBot/testdata/` (pattern: `gen_net5_gt.py`).

## Environment cheat sheet

- New engine python: `C:\Users\cael\AppData\Local\Temp\venv-sjb5\Scripts\python.exe`
  (use Windows-style paths in scripts; Git Bash /tmp does not resolve).
- Old engine: system `python3` (editable install of `...\Temp\Shengji-Bot`).
- New repo clone: `C:\Users\cael\AppData\Local\Temp\Shengji-Bot-new`
  (HEAD ab4500d); old clone: `...\Temp\Shengji-Bot` (= new-repo commit 36d781a).
- Frontend tests: `cd frontend && corepack yarn test <pattern>`;
  type check `npx tsc --noEmit -p tsconfig.json`.
