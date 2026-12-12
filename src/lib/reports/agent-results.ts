// ============================================================
// The Agent results report (agent_results_report, migration 419),
// typed and defended: outcomes first (submitted, approved, money),
// activity (messages, calls) only as context. Parsing tolerates junk
// (a row without a user id is skipped, a bad field reads as null or 0),
// plus the approval rate, the "busy, no results" flag and the CSV rows.
//
// Pure: no I/O. The API routes and the client page both import it.
// docs/agent-results.md is the contract.
// ============================================================

import type { CsvCell } from '@/lib/csv/build';

export interface AgentResultsFigures {
  submitted: number;
  approved: number;
  declined: number;
  /** Lost after a bank approval (Compass said Unfunded); its own figure, never part of declined. */
  unfunded: number;
  /** AED, the SQL's text with up to two decimals; null when junk. */
  approvedAmount: string | null;
  /** AED; null without migration 411 or when junk. */
  expectedCommission: string | null;
  /** Null when the database has no source for it. */
  messagesSent: number | null;
  callsMade: number | null;
}

export interface AgentResultsRow extends AgentResultsFigures {
  userId: string;
  name: string;
  role: string;
}

export interface AgentResultsReport {
  /** In the SQL's order (approved amount, highest first). */
  rows: AgentResultsRow[];
  totals: AgentResultsFigures;
}

const AMOUNT_RE = /^\d+(\.\d{1,2})?$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A whole, non-negative number, else null. */
function wholeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function amountOrNull(value: unknown): string | null {
  return typeof value === 'string' && AMOUNT_RE.test(value) ? value : null;
}

function figuresOf(o: Record<string, unknown>): AgentResultsFigures {
  return {
    submitted: wholeOrNull(o.submitted) ?? 0,
    approved: wholeOrNull(o.approved) ?? 0,
    declined: wholeOrNull(o.declined) ?? 0,
    // Missing before the SQL change that adds it reads as 0.
    unfunded: wholeOrNull(o.unfunded) ?? 0,
    approvedAmount: amountOrNull(o.approved_amount),
    expectedCommission: amountOrNull(o.expected_commission),
    messagesSent: wholeOrNull(o.messages_sent),
    callsMade: wholeOrNull(o.calls_made),
  };
}

/** agent_results_report's jsonb document. */
export function parseAgentResultsReport(raw: unknown): AgentResultsReport {
  const doc = record(raw);
  const rows: AgentResultsRow[] = [];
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

/** True when nobody submitted, approved, declined or lost (unfunded) anything in the period. */
export function noOutcomes(f: AgentResultsFigures): boolean {
  return (
    f.submitted === 0 &&
    f.approved === 0 &&
    f.declined === 0 &&
    f.unfunded === 0
  );
}

/**
 * Funded rate: approved (funded) / (funded + declined + unfunded) as a
 * percentage, one decimal; null when all three are 0.
 */
export function approvalRate(f: {
  approved: number;
  declined: number;
  unfunded: number;
}): number | null {
  const closed = f.approved + f.declined + f.unfunded;
  if (!(closed > 0)) return null;
  return Math.round((f.approved / closed) * 1000) / 10;
}

/** Messages sent plus calls made, a missing figure counting 0. */
export function activityOf(f: {
  messagesSent: number | null;
  callsMade: number | null;
}): number {
  return (f.messagesSent ?? 0) + (f.callsMade ?? 0);
}

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * The user ids flagged "busy, no results": activity at or above the
 * median activity of the people with any activity, activity above 0,
 * and nothing submitted or approved. No flag at all when no row has an
 * activity figure (the database has no source for either).
 */
export function flagBusyNoResults(
  rows: readonly AgentResultsRow[]
): Set<string> {
  const flagged = new Set<string>();
  if (rows.every((r) => r.messagesSent === null && r.callsMade === null)) {
    return flagged;
  }
  const active = rows.map(activityOf).filter((a) => a > 0);
  if (active.length === 0) return flagged;
  const bar = median(active);
  for (const r of rows) {
    const a = activityOf(r);
    if (a > 0 && a >= bar && r.submitted === 0 && r.approved === 0) {
      flagged.add(r.userId);
    }
  }
  return flagged;
}

/** Whether a column has any value to show (all-null columns are hidden). */
export function agentResultsColumns(report: AgentResultsReport): {
  commission: boolean;
  messages: boolean;
  calls: boolean;
} {
  const any = (pick: (f: AgentResultsFigures) => unknown) =>
    report.rows.some((r) => pick(r) !== null) || pick(report.totals) !== null;
  return {
    commission: any((f) => f.expectedCommission),
    messages: any((f) => f.messagesSent),
    calls: any((f) => f.callsMade),
  };
}

// ---------- CSV ----------

export interface AgentResultsCsvLabels {
  person: string;
  role: string;
  submitted: string;
  approved: string;
  declined: string;
  unfunded: string;
  approvalRate: string;
  approvedAmount: string;
  expectedCommission: string;
  messagesSent: string;
  callsMade: string;
  busyNoResults: string;
  total: string;
  yes: string;
  /** The translated name of a role value such as `team_leader`. */
  roleLabel: (role: string) => string;
}

/** One row per person and a totals row, for lib/csv/build.ts. */
export function agentResultsCsvRows(
  report: AgentResultsReport,
  labels: AgentResultsCsvLabels
): { header: string[]; rows: CsvCell[][] } {
  const flagged = flagBusyNoResults(report.rows);
  const figures = (f: AgentResultsFigures): CsvCell[] => [
    f.submitted,
    f.approved,
    f.declined,
    f.unfunded,
    approvalRate(f),
    f.approvedAmount,
    f.expectedCommission,
    f.messagesSent,
    f.callsMade,
  ];
  return {
    header: [
      labels.person,
      labels.role,
      labels.submitted,
      labels.approved,
      labels.declined,
      labels.unfunded,
      labels.approvalRate,
      labels.approvedAmount,
      labels.expectedCommission,
      labels.messagesSent,
      labels.callsMade,
      labels.busyNoResults,
    ],
    rows: [
      ...report.rows.map((r) => [
        r.name,
        labels.roleLabel(r.role),
        ...figures(r),
        flagged.has(r.userId) ? labels.yes : '',
      ]),
      [labels.total, '', ...figures(report.totals), ''],
    ],
  };
}
