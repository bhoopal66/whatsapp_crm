/**
 * Pure helpers for the Brain tab's "Chat tests" section
 * (components/settings/ai-brain-tests.tsx). Message keys returned here
 * are relative to the `AiBrainTests` catalogue object.
 */

import type {
  BrainTestResultRow,
  BrainTestRunStatus,
  BrainTestRunSummary,
} from './types';

/** How often the screen re-reads a queued or running run. */
export const TEST_POLL_MS = 4_000;

/** A run the background runner may still work on. */
export function isActiveRun(status: BrainTestRunStatus): boolean {
  return status === 'queued' || status === 'running';
}

/**
 * Whether to read the shown run again in TEST_POLL_MS: only while it is
 * queued or running. A finished, failed or cancelled run never changes.
 */
export function shouldPoll(run: BrainTestRunSummary | null): boolean {
  return run !== null && isActiveRun(run.status);
}

/** done/total as a whole percentage, clamped to 0..100. */
export function progressPercent(run: BrainTestRunSummary): number {
  if (run.total <= 0) return 0;
  const pct = Math.round((run.done / run.total) * 100);
  return Math.min(100, Math.max(0, pct));
}

/**
 * Passed tests out of the tests completed so far (errored ones count
 * as not passed), as a whole percentage; null before any test is done.
 */
export function passRate(run: BrainTestRunSummary): number | null {
  if (run.done <= 0) return null;
  return Math.round((Math.min(run.passed, run.done) / run.done) * 100);
}

/**
 * The release bar is every hard test passing. `met` once they all
 * passed, `pending` while the run can still pass more, `not_met` when
 * it ended short, `none` when the run has no hard tests.
 */
export type HardBar = 'met' | 'not_met' | 'pending' | 'none';

export function hardBar(run: BrainTestRunSummary): HardBar {
  if (run.hard_total <= 0) return 'none';
  if (run.hard_passed >= run.hard_total) return 'met';
  return isActiveRun(run.status) ? 'pending' : 'not_met';
}

export const RESULT_FILTERS = ['all', 'failed', 'hard', 'errors'] as const;
export type ResultFilter = (typeof RESULT_FILTERS)[number];

/** `failed` is a graded fail; `errors` is a test that could not be graded. */
export function matchesFilter(
  row: BrainTestResultRow,
  filter: ResultFilter
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'failed':
      return row.verdict === 'fail';
    case 'hard':
      return row.severity === 'hard';
    case 'errors':
      return row.verdict === 'error';
    default: {
      const never: never = filter;
      return never;
    }
  }
}

export function filterResults(
  rows: BrainTestResultRow[],
  filter: ResultFilter
): BrainTestResultRow[] {
  return rows.filter((row) => matchesFilter(row, filter));
}

export function filterCounts(
  rows: BrainTestResultRow[]
): Record<ResultFilter, number> {
  const counts = { all: 0, failed: 0, hard: 0, errors: 0 };
  for (const filter of RESULT_FILTERS) {
    counts[filter] = filterResults(rows, filter).length;
  }
  return counts;
}

/** Whether the bot handed over exactly when the test expected it to. */
export function handoffMatches(row: BrainTestResultRow): boolean {
  return row.handoff === row.expected_handoff;
}

const TEST_ERROR_KEYS: Record<string, string> = {
  test_active: 'errors.testActive',
  daily_cap: 'errors.dailyCap',
  no_tests: 'errors.noTests',
  no_ai_config: 'errors.noAiConfig',
  search_failing: 'errors.searchFailing',
  not_configured: 'errors.notConfigured',
  not_allowed: 'errors.notAllowed',
  run_not_found: 'errors.runNotFound',
  not_active: 'errors.notActive',
};

/**
 * The toast for a refused start, cancel or read. A 429 without a known
 * code is the per-person rate limit (its body has no code). `key` is
 * null for any other unknown code: the caller shows `errors.generic`,
 * never the server's own (English) text. `reload` when the screen is
 * out of date: another run is active or the run already ended (409), or
 * it is gone (404).
 */
export function testsActionError(
  status: number,
  code: unknown
): { key: string | null; reload: boolean } {
  const known =
    typeof code === 'string' ? (TEST_ERROR_KEYS[code] ?? null) : null;
  const key = known ?? (status === 429 ? 'errors.rateLimited' : null);
  return { key, reload: status === 409 || status === 404 };
}

/**
 * One read of a run at a time. `next()` aborts the read still in flight
 * and returns the signal for the new one, so an older response that
 * lands last is dropped instead of flipping the status back for a poll
 * cycle; `abort()` drops the one in flight (unmount, another run).
 */
export function latestOnly(): { next(): AbortSignal; abort(): void } {
  let current: AbortController | null = null;
  return {
    next() {
      current?.abort();
      current = new AbortController();
      return current.signal;
    },
    abort() {
      current?.abort();
      current = null;
    },
  };
}
