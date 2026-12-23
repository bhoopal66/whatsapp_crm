// ============================================================
// A deal's forecast category and a stage's win probability (migration
// 473), shared by the deal form, the pipeline settings and the public
// API so each refuses what the database's CHECKs would.
// ============================================================

/** 473's deals_forecast_category_check, in the order the form lists them. */
export const FORECAST_CATEGORIES = [
  'pipeline',
  'best_case',
  'commit',
  'omitted',
] as const;
export type ForecastCategory = (typeof FORECAST_CATEGORIES)[number];

export function isForecastCategory(v: unknown): v is ForecastCategory {
  return (FORECAST_CATEGORIES as readonly unknown[]).includes(v);
}

/** A win probability as the database takes it: a whole number 0-100,
 *  or null for none. Undefined when the value is not one. */
export function parseWinProbability(v: unknown): number | null | undefined {
  if (v === null || v === '') return null;
  // Digits only in text: Number() would read '1e2' or '0x10'.
  const n =
    typeof v === 'string'
      ? /^\d{1,3}$/.test(v.trim())
        ? Number(v.trim())
        : NaN
      : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100)
    return undefined;
  return n;
}

/** A deal's value weighted by its stage's probability; null when either
 *  is missing. */
export function weightedValue(
  value: number | null | undefined,
  probability: number | null | undefined
): number | null {
  if (value === null || value === undefined) return null;
  if (probability === null || probability === undefined) return null;
  return (value * probability) / 100;
}

/**
 * The share (0-1) of an open deal's value a stage counts for in the
 * weighted pipeline: the stage's own win probability when one is set
 * (473), else a guess from its place on the board (the first ≈ 10%,
 * rising to 90%, the last 100%).
 */
export function stageWinShare(
  stage: { id: string; win_probability?: number | null },
  sortedStages: readonly { id: string }[]
): number {
  const set = stage.win_probability;
  if (typeof set === 'number' && set >= 0 && set <= 100) return set / 100;
  const n = sortedStages.length;
  if (n <= 1) return 1;
  const index = sortedStages.findIndex((s) => s.id === stage.id);
  if (index < 0) return 0;
  if (index === n - 1) return 1;
  const slots = n - 1;
  if (slots <= 1) return 0.1;
  const t = index / (slots - 1);
  return 0.1 + t * (0.9 - 0.1);
}
