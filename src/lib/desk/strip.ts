/**
 * The desk strip's relative time (spec 8.3, "Oldest unsorted: 38 min").
 * Pure: the unit and the whole number are returned, the screen words them
 * (`Desk.strip.age`), so Korean and English each get their own text.
 */
export type StripAgeUnit = 'now' | 'min' | 'hour' | 'day';

export interface StripAge {
  unit: StripAgeUnit;
  n: number;
}

/**
 * `null` when nothing waits (or the age is unknown); under one minute is
 * `now`; whole minutes below an hour, whole hours below two days, then
 * whole days.
 */
export function stripAge(seconds: number | null | undefined): StripAge | null {
  if (seconds === null || seconds === undefined) return null;
  if (!Number.isFinite(seconds)) return null;
  const s = Math.max(0, seconds);
  if (s < 60) return { unit: 'now', n: 0 };
  const m = Math.floor(s / 60);
  if (m < 60) return { unit: 'min', n: m };
  const h = Math.floor(m / 60);
  if (h < 48) return { unit: 'hour', n: h };
  return { unit: 'day', n: Math.floor(h / 24) };
}
