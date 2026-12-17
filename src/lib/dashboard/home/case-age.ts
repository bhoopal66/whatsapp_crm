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

/** What the age count reads of a case: ISO strings in the browser, Dates on the server. */
export interface AgeRow {
  lastActivityAt: string | Date | null;
  openedAt: string | Date | null;
}

/** The age bar's counts from the server (GET /api/cases/ages). */
export interface CaseAges {
  /** One count per CASE_AGE_BOUNDS entry. */
  counts: number[];
  /** The server stopped reading at its page cap: every count is a floor. */
  truncated: boolean;
}

/** Whole days since `iso`, never negative; null when it is not a date. */
export function daysSince(iso: string | Date | null, now: Date): number | null {
  if (!iso) return null;
  const t = iso instanceof Date ? iso.getTime() : Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / DAY_MS));
}

/**
 * Count cases into the CASE_AGE_BOUNDS buckets: the one rule, used by the
 * browser and by GET /api/cases/ages. A case with neither a last activity
 * nor an opening date is left out of every bucket.
 */
export function countCaseAges(rows: readonly AgeRow[], now: Date): number[] {
  const counts = CASE_AGE_BOUNDS.map(() => 0);
  for (const row of rows) {
    const days = daysSince(row.lastActivityAt ?? row.openedAt, now);
    if (days === null) continue;
    const i = CASE_AGE_BOUNDS.findIndex(
      ([min, max]) => days >= min && (max === null || days <= max)
    );
    counts[i] += 1;
  }
  return counts;
}

/**
 * The age buckets of the open cases. When the list was cut at its limit
 * (`truncated`), every count is a floor.
 */
export function caseAgeBuckets(
  rows: readonly AgeRow[],
  truncated: boolean,
  now: Date
): { buckets: CaseAgeBucket[]; counted: number } {
  return bucketsFromCounts(countCaseAges(rows, now), truncated);
}

/** The buckets of already counted cases. */
export function bucketsFromCounts(
  counts: readonly number[],
  truncated: boolean
): { buckets: CaseAgeBucket[]; counted: number } {
  const counted = counts.reduce((a, b) => a + b, 0);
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
 * Which numbers the bar is drawn from. A list that was not cut is counted
 * as it stands; a cut one is a biased sample (most overdue first), so the
 * bar waits for the server's full count and, without it, is not drawn.
 */
export function chooseAgeBuckets(
  open: { rows: readonly AgeRow[]; truncated: boolean },
  ages: CaseAges | null,
  now: Date
): { buckets: CaseAgeBucket[]; counted: number } | null {
  if (!open.truncated) return caseAgeBuckets(open.rows, false, now);
  if (!ages || ages.counts.length !== CASE_AGE_BOUNDS.length) return null;
  return bucketsFromCounts(ages.counts, ages.truncated);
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
