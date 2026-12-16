// ============================================================
// The Submissions report (migration 445): where cases stand in the
// submission tracker, how long submission to approval takes, which
// cases are stuck with which coordinator, and what the coordinators
// answered the reminders. `submission_dashboard()` computes everything;
// this module parses its jsonb defensively (a missing or wrong-typed
// key becomes a safe default, never a throw) and holds the page's pure
// helpers. docs/submission-dashboard.md is the contract.
// ============================================================

/** The "stuck after" choices, in days in the current status. */
export const STUCK_DAY_OPTIONS = [3, 5, 7, 14, 30] as const;
export const DEFAULT_STUCK_DAYS = 7;
/** 445's p_stuck_days bounds. */
export const STUCK_DAYS_MIN = 1;
export const STUCK_DAYS_MAX = 365;

export const SUBMISSIONS_NOT_MIGRATED_MESSAGE =
  'The submissions report needs database migration 445.';

/** `?stuck=` as a whole number of days in 1..365, else the default. */
export function parseStuckDays(raw: string | null): number | null {
  if (raw === null || raw === '') return DEFAULT_STUCK_DAYS;
  if (!/^\d{1,3}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= STUCK_DAYS_MIN && n <= STUCK_DAYS_MAX ? n : null;
}

export type ReminderPurpose = 'not_submitted' | 'bank_feedback';

export interface SubmissionTotals {
  open: number;
  toSubmit: number;
  stuck: number;
  openAmount: string;
  approved: number;
  avgSubmitDays: number | null;
  medianSubmitDays: number | null;
  submitMeasured: number;
  avgOpenDays: number | null;
  medianOpenDays: number | null;
  avgToSubmitDays: number | null;
  toSubmitMeasured: number;
}

export interface StatusRow {
  status: string;
  /** No tracker status yet: the case's stage stands in. */
  fromStage: boolean;
  cases: number;
  stuck: number;
  avgDays: number | null;
  maxDays: number | null;
  amount: string;
}

export interface CoordinatorRow {
  /** null: cases with no coordinator. */
  userId: string | null;
  name: string | null;
  open: number;
  toSubmit: number;
  stuck: number;
  oldestDays: number | null;
  approved: number;
  avgOpenDays: number | null;
  openReminders: number;
  answeredReminders: number;
}

export interface BankRow {
  bankCode: string | null;
  bankName: string | null;
  open: number;
  approved: number;
  avgSubmitDays: number | null;
  avgOpenDays: number | null;
}

export interface WeekRow {
  /** The week's Monday, YYYY-MM-DD, in the report's zone. */
  week: string;
  approved: number;
  avgSubmitDays: number | null;
  avgOpenDays: number | null;
}

export interface Reminder {
  purpose: string;
  question: string;
  answer: string | null;
  askedAt: string | null;
  answeredAt: string | null;
}

export interface StuckCase {
  caseId: string;
  refNumber: string | null;
  customer: string | null;
  bankName: string | null;
  status: string;
  fromStage: boolean;
  since: string | null;
  days: number;
  coordinatorId: string | null;
  coordinator: string | null;
  amount: string | null;
  reminder: Reminder | null;
}

export interface ReminderReply extends Reminder {
  caseId: string;
  refNumber: string | null;
  customer: string | null;
  coordinator: string | null;
}

export interface SubmissionReport {
  generatedAt: string | null;
  stuckDays: number;
  remindersInstalled: boolean;
  totals: SubmissionTotals;
  statuses: StatusRow[];
  coordinators: CoordinatorRow[];
  banks: BankRow[];
  weeks: WeekRow[];
  stuck: StuckCase[];
  replies: ReminderReply[];
}

/** The coordinator table's number columns, in order. */
const COORDINATOR_COLUMNS = [
  'open',
  'toSubmit',
  'stuck',
  'oldest',
  'approved',
  'avgOpenDays',
] as const;
/** The two about the coordinator reminders. */
const REMINDER_COLUMNS = ['waiting', 'answered'] as const;

export type CoordinatorColumn =
  (typeof COORDINATOR_COLUMNS)[number] | (typeof REMINDER_COLUMNS)[number];

/**
 * The reminders are a feature of their own (their question purposes may
 * not exist yet): until they do, the page leaves out everything about
 * them, so nothing on it asks for answers nobody was asked for.
 */
export function coordinatorColumns(
  report: Pick<SubmissionReport, 'remindersInstalled'>
): CoordinatorColumn[] {
  return report.remindersInstalled
    ? [...COORDINATOR_COLUMNS, ...REMINDER_COLUMNS]
    : [...COORDINATOR_COLUMNS];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): Obj[] =>
  Array.isArray(v)
    ? v.filter(
        (x): x is Obj =>
          x !== null && typeof x === 'object' && !Array.isArray(x)
      )
    : [];
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;
/** A count: a finite whole number >= 0, else 0. */
const int = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
/** Days: a finite number (jsonb numerics arrive as numbers), else null. */
const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)))
    return Number(v);
  return null;
};
const amount = (v: unknown): string =>
  typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? v : '0.00';

function parseReminder(v: unknown): Reminder | null {
  const o = obj(v);
  const question = str(o.question);
  if (!question) return null;
  return {
    purpose: str(o.purpose) ?? '',
    question,
    answer: str(o.answer),
    askedAt: str(o.asked_at),
    answeredAt: str(o.answered_at),
  };
}

/** `submission_dashboard()`'s jsonb, in the app's shape. */
export function parseSubmissionReport(raw: unknown): SubmissionReport {
  const root = obj(raw);
  const t = obj(root.totals);
  return {
    generatedAt: str(root.generated_at),
    stuckDays: int(root.stuck_days) || DEFAULT_STUCK_DAYS,
    remindersInstalled: root.reminders_installed === true,
    totals: {
      open: int(t.open),
      toSubmit: int(t.to_submit),
      stuck: int(t.stuck),
      openAmount: amount(t.open_amount),
      approved: int(t.approved),
      avgSubmitDays: num(t.avg_submit_days),
      medianSubmitDays: num(t.median_submit_days),
      submitMeasured: int(t.submit_measured),
      avgOpenDays: num(t.avg_open_days),
      medianOpenDays: num(t.median_open_days),
      avgToSubmitDays: num(t.avg_to_submit_days),
      toSubmitMeasured: int(t.to_submit_measured),
    },
    statuses: arr(root.statuses).map((s) => ({
      status: str(s.status) ?? '—',
      fromStage: s.from_stage === true,
      cases: int(s.cases),
      stuck: int(s.stuck),
      avgDays: num(s.avg_days),
      maxDays: num(s.max_days),
      amount: amount(s.amount),
    })),
    coordinators: arr(root.coordinators).map((c) => ({
      userId: str(c.user_id),
      name: str(c.name),
      open: int(c.open),
      toSubmit: int(c.to_submit),
      stuck: int(c.stuck),
      oldestDays: num(c.oldest_days),
      approved: int(c.approved),
      avgOpenDays: num(c.avg_open_days),
      openReminders: int(c.open_reminders),
      answeredReminders: int(c.answered_reminders),
    })),
    banks: arr(root.banks).map((b) => ({
      bankCode: str(b.bank_code),
      bankName: str(b.bank_name),
      open: int(b.open),
      approved: int(b.approved),
      avgSubmitDays: num(b.avg_submit_days),
      avgOpenDays: num(b.avg_open_days),
    })),
    weeks: arr(root.weeks)
      .filter((w) => typeof w.week === 'string')
      .map((w) => ({
        week: String(w.week),
        approved: int(w.approved),
        avgSubmitDays: num(w.avg_submit_days),
        avgOpenDays: num(w.avg_open_days),
      })),
    stuck: arr(root.stuck)
      .filter((s) => typeof s.case_id === 'string')
      .map((s) => ({
        caseId: String(s.case_id),
        refNumber: str(s.ref_number),
        customer: str(s.customer),
        bankName: str(s.bank_name),
        status: str(s.status) ?? '—',
        fromStage: s.from_stage === true,
        since: str(s.since),
        days: num(s.days) ?? 0,
        coordinatorId: str(s.coordinator_id),
        coordinator: str(s.coordinator),
        amount: typeof s.amount === 'string' ? amount(s.amount) : null,
        reminder: parseReminder(s.reminder),
      })),
    replies: arr(root.replies)
      .filter((r) => typeof r.case_id === 'string')
      .flatMap((r) => {
        const base = parseReminder(r);
        if (!base) return [];
        return [
          {
            ...base,
            caseId: String(r.case_id),
            refNumber: str(r.ref_number),
            customer: str(r.customer),
            coordinator: str(r.coordinator),
          },
        ];
      }),
  };
}

/**
 * How the period's average compares with the first half of the weeks
 * shown: the change in days of the second half against the first, by
 * approval-weighted average of `pick`. null when either half has no
 * measured approval (nothing to compare).
 */
export function trendChange(
  weeks: readonly WeekRow[],
  pick: (w: WeekRow) => number | null
): number | null {
  const measured = weeks.filter((w) => pick(w) !== null && w.approved > 0);
  if (measured.length < 2) return null;
  const mid = Math.floor(measured.length / 2);
  const avg = (rows: readonly WeekRow[]) => {
    const n = rows.reduce((s, w) => s + w.approved, 0);
    return n === 0
      ? null
      : rows.reduce((s, w) => s + (pick(w) as number) * w.approved, 0) / n;
  };
  const first = avg(measured.slice(0, mid));
  const second = avg(measured.slice(mid));
  if (first === null || second === null) return null;
  // "|| 0": a change that rounds to nothing is 0, not -0 ("-0.0").
  return Math.round((second - first) * 10) / 10 || 0;
}

/**
 * Whether the tracker sends amounts at all. Compass does not, so the sums
 * are 0.00 for every status: the page then leaves amounts out.
 */
export function hasAmounts(report: Pick<SubmissionReport, 'totals'>): boolean {
  return Number(report.totals.openAmount) > 0;
}
