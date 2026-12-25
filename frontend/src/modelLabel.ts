/**
 * Display helpers for locally stored custom models: parameter counting and
 * the "(Custom) (size) (params)" dropdown label.
 */

import { formatBytes } from "./shengjiBot/benchmark";
import { StoredModelInfo } from "./modelStore";

export const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object";

/** Counts the numeric leaves of a weights object (its parameter count). */
export const countNumericLeaves = (value: unknown): number => {
  if (typeof value === "number") {
    return 1;
  }
  if (Array.isArray(value)) {
    return value.reduce((a, v) => a + countNumericLeaves(v), 0);
  }
  if (isObject(value)) {
    return Object.values(value).reduce<number>(
      (a, v) => a + countNumericLeaves(v),
      0,
    );
  }
  return 0;
};

/** Compact count, e.g. 1.2M or 345.6K. */
export const formatCount = (n: number): string => {
  if (n >= 1000000) {
    return `${(n / 1000000).toFixed(1)}M`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}K`;
  }
  return `${n}`;
};

/** Dropdown label: "<name> (Custom) (<size>) (<params> params)". */
export const customModelLabel = (m: StoredModelInfo): string => {
  const params =
    m.params !== undefined ? ` (${formatCount(m.params)} params)` : "";
  return `${m.name} (Custom) (${formatBytes(m.size)})${params}`;
};
