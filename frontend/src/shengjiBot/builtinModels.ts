import { parseNpz } from "./npz";
import { modelFromNpz, ShengjiBotModel } from "./net";

/**
 * The six base models shipped with the site, ported from the Shengji-Bot
 * project (https://github.com/cosmaticdev/Shengji-Bot). The .npz files live
 * in frontend/static/models and are copied to dist/models at build time;
 * they run entirely in the browser like uploaded models.
 *
 * The id is used directly as the ModelSource `{ Browser: id }` value, so it
 * must not collide with IndexedDB-generated ids of uploaded models.
 */
export interface BuiltinModelInfo {
  id: string;
  name: string;
  file: string;
  tier: number;
  parameters: number;
  worlds: number;
  blurb: string;
}

export const BUILTIN_MODELS: BuiltinModelInfo[] = [
  {
    id: "level1",
    name: "Level 1 Novice",
    file: "level1.npz",
    tier: 1,
    parameters: 86502,
    worlds: 0,
    blurb: "Smallest and fastest network; a gentle opponent.",
  },
  {
    id: "level2",
    name: "Level 2 Casual",
    file: "level2.npz",
    tier: 2,
    parameters: 179142,
    worlds: 0,
    blurb: "A casual-width network that plays a reasonable game.",
  },
  {
    id: "level3",
    name: "Level 3 Regular",
    file: "level3.npz",
    tier: 3,
    parameters: 537606,
    worlds: 0,
    blurb: "A solid mid-size network for a regular challenge.",
  },
  {
    id: "level4",
    name: "Level 4 Expert",
    file: "level4.npz",
    tier: 4,
    parameters: 708870,
    worlds: 0,
    blurb: "A wide expert network; strong play at moderate speed.",
  },
  {
    id: "level5",
    name: "Level 5 Master",
    file: "level5.npz",
    tier: 4,
    parameters: 708870,
    worlds: 24,
    blurb:
      "Expert-width network trained with look-ahead search. The browser runs it network-only (no search), so it plays weaker than in the reference engine.",
  },
  {
    id: "level6",
    name: "Level 6 Grandmaster",
    file: "level6.npz",
    tier: 5,
    parameters: 4024418,
    worlds: 100,
    blurb:
      "The largest network (about 4.0M parameters, 7 MB of weights). The browser runs it network-only (no search); expect slower moves and higher memory use.",
  },
];

export function builtinModelById(id: string): BuiltinModelInfo | undefined {
  return BUILTIN_MODELS.find((m) => m.id === id);
}

const cache = new Map<string, Promise<ShengjiBotModel>>();

/**
 * Fetches and parses a built-in model, caching the promise so each model is
 * only downloaded and parsed once per tab. Padding to the current feature
 * format happens in shengjiBotPolicy, together with the encoder.
 */
export function loadBuiltinModel(id: string): Promise<ShengjiBotModel> {
  const info = builtinModelById(id);
  if (info === undefined) {
    return Promise.reject(new Error(`unknown built-in model "${id}"`));
  }
  let pending = cache.get(id);
  if (pending === undefined) {
    pending = fetch(`models/${info.file}`)
      .then((r) => {
        if (!r.ok) {
          throw new Error(
            `failed to fetch built-in model ${info.file}: HTTP ${r.status}`,
          );
        }
        return r.arrayBuffer();
      })
      .then((buf) => parseNpz(new Uint8Array(buf)))
      .then((parsed) => modelFromNpz(parsed));
    cache.set(id, pending);
  }
  return pending;
}
