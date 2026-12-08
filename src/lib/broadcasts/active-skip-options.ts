import {
  ACTIVE_SKIP_DEFAULT_DAYS,
  ACTIVE_SKIP_PERIODS,
} from '@/lib/broadcasts/active-skip';

// ============================================================
// The wizard's "Skip numbers with an active chat or an open
// application" box (step 2): what ticking and unticking write, and the
// periods its select offers. Client-safe and pure.
// ============================================================

/** One entry of the period select. */
export interface ActiveSkipOption {
  days: number;
  /** Whole months for an offered period; null for a period off the list. */
  months: number | null;
}

/**
 * The periods to offer while `period` is the one shown: the four of
 * `ACTIVE_SKIP_PERIODS` (30 days a month), plus `period` itself when a
 * draft edited by hand holds one that is not on the list, so it is kept
 * and shown as days until the admin picks another.
 */
export function activeSkipOptions(period: number): ActiveSkipOption[] {
  const offered: ActiveSkipOption[] = ACTIVE_SKIP_PERIODS.map((days) => ({
    days,
    months: days / 30,
  }));
  if (period <= 0 || offered.some((o) => o.days === period)) return offered;
  return [...offered, { days: period, months: null }].sort(
    (a, b) => a.days - b.days
  );
}

/**
 * What the box writes to `audience.skipActiveDays`: 0 when unticked
 * (never undefined, which reads as on), else the period chosen last,
 * or the default when none was.
 */
export function activeSkipAfterToggle(
  checked: boolean,
  lastPeriod: number
): number {
  if (!checked) return 0;
  return lastPeriod > 0 ? lastPeriod : ACTIVE_SKIP_DEFAULT_DAYS;
}
