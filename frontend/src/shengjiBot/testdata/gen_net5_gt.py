#!/usr/bin/env python3
"""Ground truth for the JS net port, format 5: NPZ parsing + MLP forward pass.

Run with the NEW engine installed (venv-sjb5):
  /tmp/venv-sjb5/Scripts/python.exe gen_net5_gt.py

Writes format5_net.json next to this script. Covers the six new format-5
levels and the five old format-3 levels (loaded through the new engine, which
zero-pads their first layers — the same padding the JS port does), so the
generated cases exercise both the forward pass and the padding path. All
inputs are in the CURRENT (format 5) layout. Seeded, so re-running reproduces
the file byte for byte.
"""
import json
from pathlib import Path

import numpy as np

from shengji_bot.engine.net import Net
from shengji_bot.model import load_model

HERE = Path(__file__).resolve().parent
NEW_MODELS = Path("C:/Users/cael/AppData/Local/Temp/shengji-new-levels")
OLD_MODELS = Path("C:/Users/cael/AppData/Local/Temp/Shengji-Bot/shengji_bot/models")

rng = np.random.default_rng(20260426)


def cases(net, n_cases, inputs):
    out = []
    for _ in range(n_cases):
        # sparse-ish byte features like real encodings: mostly zeros
        x = (rng.random(inputs) < 0.15) * rng.integers(1, 251, inputs)
        x = x.astype(np.uint8)
        y = net(x[None, :])[0]
        out.append({"x": x.tolist(), "y": [float(v) for v in y]})
    return out


def entry(path):
    m = load_model(path)
    with np.load(path, allow_pickle=False) as z:
        raw_meta = json.loads(str(z["meta"]))
    play, setup = Net(m.play), Net(m.setup)
    belief = Net(m.belief) if m.belief else None
    loaded_params = sum(
        w.size + b.size for net in (m.play, m.setup, m.belief) for w, b in net
    )
    e = {
        "file": Path(path).name,
        "format": raw_meta["format"],
        "name": m.name,
        "tier": m.tier,
        "goal": [float(g) for g in m.goal],
        "worlds": m.worlds,
        "params": loaded_params,
        "params_file": raw_meta.get("params"),
        "play_layers": [[list(w.shape), list(b.shape)] for w, b in m.play],
        "setup_layers": [[list(w.shape), list(b.shape)] for w, b in m.setup],
        "play_inputs": play.inputs,
        "setup_inputs": setup.inputs,
        "play_cases": cases(play, 8, play.inputs),
        "setup_cases": cases(setup, 4, setup.inputs),
    }
    if belief is not None:
        e["belief_layers"] = [[list(w.shape), list(b.shape)] for w, b in m.belief]
        e["belief_inputs"] = belief.inputs
        e["belief_cases"] = cases(belief, 4, belief.inputs)
    return e


out = {"models": []}
for n in range(1, 7):
    out["models"].append(entry(NEW_MODELS / f"level{n}.npz"))
for n in range(1, 6):
    out["models"].append(entry(OLD_MODELS / f"level{n}.npz"))

path = HERE / "format5_net.json"
path.write_text(json.dumps(out))
print(f"wrote {path} ({path.stat().st_size:,} bytes, {len(out['models'])} models)")
