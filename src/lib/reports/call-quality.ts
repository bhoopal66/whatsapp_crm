// ============================================================
// The Call quality report (call_quality_report, migration 459), typed
// and defended: per person, how many of their calls were analysed, the
// average coaching score and its spread, the customers' mood, and the
// trend against the period before. Parsing tolerates junk (a row
// without a user id is skipped, a bad figure reads as 0 or null), plus
// the trend, the "needs coaching" flag and the CSV rows.
//
// Pure: no I/O. The API routes and the client page both import it.
// docs/call-quality-report.md is the contract.
// ============================================================

import type { CsvCell } from '@/lib/csv/build';

export interface CallQualityFigures {
  transcribed: number;
  analysed: number;
  scored: number;
  /** Out of 10, one decimal; null when no call had a score. */
  avgScore: number | null;
  /** Scores 1-5, 6-7 and 8-10. */
  low: number;
  mid: number;
  high: number;
  positive: number;
  neutral: number;
  negative: number;
  mixed: number;
  /** Calls where the customer's engagement was high. */
  engaged: number;
  prevScored: number;
  prevAvgScore: number | null;
}

export interface CallQualityRow extends CallQualityFigures {
  userId: string;
  name: string;
  role: string;
}

export interface CallQualityReport {
  /** In the SQL's order: lowest average first, no score last. */
  rows: CallQualityRow[];
  totals: CallQualityFigures;
}

/**
 * "Needs coaching": an average under 6 (below "polite and clear, the
 * basics covered" on 402's scale) over at least this many scored
 * calls. Fewer calls say too little about a person to flag them.
 */
export const COACHING_MIN_CALLS = 3;
export const COACHING_BELOW = 6;

/**
 * A trend under this many points either way reads as steady: one
 * decimal of an average over a handful of calls moves on its own.
 */
export const TREND_STEADY_WITHIN = 0.5;

const SCORE_RE = /^(10(\.0)?|[1-9](\.\d)?)$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function whole(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : 0;
}

/** The SQL's one-decimal text, 1.0 to 10.0, else null. */
function scoreOrNull(value: unknown): number | null {
  return typeof value === 'string' && SCORE_RE.test(value)
    ? Number(value)
    : null;
}

function figuresOf(o: Record<string, unknown>): CallQualityFigures {
  return {
    transcribed: whole(o.transcribed),
    analysed: whole(o.analysed),
    scored: whole(o.scored),
    avgScore: scoreOrNull(o.avg_score),
    low: whole(o.low),
    mid: whole(o.mid),
    high: whole(o.high),
    positive: whole(o.positive),
    neutral: whole(o.neutral),
    negative: whole(o.negative),
    mixed: whole(o.mixed),
    engaged: whole(o.engaged),
    prevScored: whole(o.prev_scored),
    prevAvgScore: scoreOrNull(o.prev_avg_score),
  };
}

/** call_quality_report's jsonb document. */
export function parseCallQualityReport(raw: unknown): CallQualityReport {
  const doc = record(raw);
  const rows: CallQualityRow[] = [];
  for (const item of Array.isArray(doc.rows) ? doc.rows : []) {
    const o = record(item);
    if (typeof o.user_id !== 'string' || !o.user_id) continue;
    rows.push({
      userId: o.user_id,
      name: typeof o.name === 'string' ? o.name : '',
      role: typeof o.role === 'string' ? o.role : '',
      ...figuresOf(o),
    });
  }
  return { rows, totals: figuresOf(record(doc.totals)) };
}

export type Trend = 'up' | 'down' | 'steady';

/**
 * The average against the period before: the change rounded to one
 * decimal and its direction; null when either period has no score.
 */
export function scoreTrend(
  f: Pick<CallQualityFigures, 'avgScore' | 'prevAvgScore'>
): { delta: number; trend: Trend } | null {
  if (f.avgScore === null || f.prevAvgScore === null) return null;
  const delta = Math.round((f.avgScore - f.prevAvgScore) * 10) / 10;
  const trend: Trend =
    Math.abs(delta) < TREND_STEADY_WITHIN
      ? 'steady'
      : delta > 0
        ? 'up'
        : 'down';
  return { delta, trend };
}

/** True for an average under 6 over at least 3 scored calls. */
export function needsCoaching(
  f: Pick<CallQualityFigures, 'avgScore' | 'scored'>
): boolean {
  return (
    f.avgScore !== null &&
    f.scored >= COACHING_MIN_CALLS &&
    f.avgScore < COACHING_BELOW
  );
}

/**
 * Analysed calls as a share of transcribed ones, a whole percentage;
 * null when nothing was transcribed. Capped at 100: an analysis can
 * outlive nothing (402 drops it with its transcript), but a junk row
 * must not print 150%.
 */
export function coverage(
  f: Pick<CallQualityFigures, 'analysed' | 'transcribed'>
): number | null {
  if (!(f.transcribed > 0)) return null;
  return Math.min(100, Math.round((f.analysed / f.transcribed) * 100));
}

/** A share of the analysed calls, a whole percentage; null when none. */
export function shareOf(n: number, analysed: number): number | null {
  if (!(analysed > 0)) return null;
  return Math.round((n / analysed) * 100);
}

// ---------- CSV ----------

export interface CallQualityCsvLabels {
  person: string;
  role: string;
  transcribed: string;
  analysed: string;
  scored: string;
  avgScore: string;
  prevAvgScore: string;
  change: string;
  low: string;
  mid: string;
  high: string;
  positive: string;
  neutral: string;
  negative: string;
  mixed: string;
  engaged: string;
  needsCoaching: string;
  total: string;
  yes: string;
  /** The translated name of a role value such as `team_leader`. */
  roleLabel: (role: string) => string;
}

/** One row per person and a totals row, for lib/csv/build.ts. */
export function callQualityCsvRows(
  report: CallQualityReport,
  labels: CallQualityCsvLabels
): { header: string[]; rows: CsvCell[][] } {
  const figures = (f: CallQualityFigures): CsvCell[] => [
    f.transcribed,
    f.analysed,
    f.scored,
    f.avgScore,
    f.prevAvgScore,
    scoreTrend(f)?.delta ?? null,
    f.low,
    f.mid,
    f.high,
    f.positive,
    f.neutral,
    f.negative,
    f.mixed,
    f.engaged,
  ];
  return {
    header: [
      labels.person,
      labels.role,
      labels.transcribed,
      labels.analysed,
      labels.scored,
      labels.avgScore,
      labels.prevAvgScore,
      labels.change,
      labels.low,
      labels.mid,
      labels.high,
      labels.positive,
      labels.neutral,
      labels.negative,
      labels.mixed,
      labels.engaged,
      labels.needsCoaching,
    ],
    rows: [
      ...report.rows.map((r) => [
        r.name,
        labels.roleLabel(r.role),
        ...figures(r),
        needsCoaching(r) ? labels.yes : '',
      ]),
      [labels.total, '', ...figures(report.totals), ''],
    ],
  };
}
