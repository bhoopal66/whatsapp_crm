import type { InboxRow } from '@/lib/cases/ui';

import { casesHref, type CaseFigure } from './cases';

// ------------------------------------------------------------
// The home Cases card's age bar: the open cases split by how long each
// has gone without activity (its last activity, else when it opened), in
// whole days. Pure; from the same open-cases list as the rest of the card.
// ------------------------------------------------------------

export interface CaseAgeBucket {
  /** Whole days without activity, inclusive. */
  minDays: number;
  /** Inclusive upper bound; null for the open-ended last bucket. */
  maxDays: number | null;
  count: CaseFigure;
  /** This bucket's part of the counted cases, 0..1: the segment's width. */
  share: number;
}

/** 0-2, 3-7, 8-14, 15-30 and over 30 days. */
export const CASE_AGE_BOUNDS: readonly (readonly [number, number | null])[] = [
  [0, 2],
  [3, 7],
  [8, 14],
  [15, 30],
  [31, null],
];

const DAY_MS = 86_400_000;

/** Whole days since `iso`, never negative; null when it is not a date. */
export function daysSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / DAY_MS));
}

/**
 * Count the open cases into the age buckets. A case with neither a last
 * activity nor an opening date is left out of every bucket. When the list
 * was cut at its limit (`truncated`), every count is a floor.
 */
export function caseAgeBuckets(
  rows: readonly InboxRow[],
  truncated: boolean,
  now: Date
): { buckets: CaseAgeBucket[]; counted: number } {
  const counts = CASE_AGE_BOUNDS.map(() => 0);
  let counted = 0;
  for (const row of rows) {
    const days = daysSince(row.lastActivityAt ?? row.openedAt, now);
    if (days === null) continue;
    const i = CASE_AGE_BOUNDS.findIndex(
      ([min, max]) => days >= min && (max === null || days <= max)
    );
    counts[i] += 1;
    counted += 1;
  }
  return {
    counted,
    buckets: CASE_AGE_BOUNDS.map(([minDays, maxDays], i) => ({
      minDays,
      maxDays,
      count: { count: counts[i], atLeast: truncated },
      share: counted > 0 ? counts[i] / counted : 0,
    })),
  };
}

/**
 * Where a bucket opens: the cases list with no activity for at least the
 * bucket's lower bound (the list's filter is open-ended, so a middle
 * bucket's link also lists the older cases). The first bucket opens the
 * whole list.
 */
export function caseAgeHref(bucket: Pick<CaseAgeBucket, 'minDays'>): string {
  return bucket.minDays > 0
    ? casesHref({ noActivityDays: bucket.minDays })
    : casesHref();
}
