/**
 * The case desk's Ready check and the team-lead overview's extra
 * columns (migration 366). Pure: parsing what the database answers and
 * merging it with 220's overview, so it is tested without a database.
 * The database decides; this only reads and shows.
 */

import type { OverviewRow } from './store';

/**
 * Every blocker 366's desk_case_ready_eval can name, in the order it
 * names them. A document blocker carries the doc key (`MISSING:moa`).
 * ready.test.ts reads the migration and fails when this list drifts.
 */
export const READY_BLOCKER_CODES = [
  'NO_CHECKLIST',
  'MISSING',
  'NOT_PASSED',
  'EXPIRES_TOO_SOON',
  'SIGN_OFF_STALE',
  'NO_SIGN_OFF',
] as const;
export type ReadyBlockerCode = (typeof READY_BLOCKER_CODES)[number];

export interface ReadyBlocker {
  /** A known code, or `UNKNOWN` for one this build does not know. */
  code: ReadyBlockerCode | 'UNKNOWN';
  /** The document a document blocker is about. */
  docKey: string | null;
  /** The code as the database wrote it. */
  raw: string;
}

export type SignOffStatus =
  'approved' | 'stale' | 'pending' | 'rejected' | 'none' | 'reviewer_off';

export interface ReadyCheck {
  ready: boolean;
  blockers: ReadyBlocker[];
  signOff: { status: SignOffStatus; decidedAt: string | null };
}

const KNOWN: ReadonlySet<string> = new Set(READY_BLOCKER_CODES);
const SIGN_OFF: ReadonlySet<string> = new Set([
  'approved',
  'stale',
  'pending',
  'rejected',
  'none',
  'reviewer_off',
]);

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function parseBlocker(raw: string): ReadyBlocker {
  const i = raw.indexOf(':');
  const code = i < 0 ? raw : raw.slice(0, i);
  const docKey = i < 0 ? null : raw.slice(i + 1) || null;
  return {
    code: KNOWN.has(code) ? (code as ReadyBlockerCode) : 'UNKNOWN',
    docKey,
    raw,
  };
}

/**
 * 366's answer as a ReadyCheck. Fails closed: anything unreadable is
 * not ready (an empty or malformed answer never shows as ready).
 */
export function parseReadyCheck(v: unknown): ReadyCheck {
  let o = obj(v);
  // A scalar jsonb RPC may arrive wrapped in its function's name.
  if (!('ready' in o) && Object.keys(o).length === 1)
    o = obj(Object.values(o)[0]);
  const blockers = Array.isArray(o.blockers)
    ? o.blockers.filter((b): b is string => typeof b === 'string')
    : [];
  const sign = obj(o.sign_off);
  const status = typeof sign.status === 'string' ? sign.status : 'none';
  return {
    ready: o.ready === true && blockers.length === 0,
    blockers: blockers.map(parseBlocker),
    signOff: {
      status: (SIGN_OFF.has(status) ? status : 'none') as SignOffStatus,
      decidedAt: typeof sign.decided_at === 'string' ? sign.decided_at : null,
    },
  };
}

/**
 * Whether the Ready check should offer "Request review" (376): the
 * sign-off is what blocks (none, rejected, or older than a newer file)
 * and no draft is already waiting for a decision. 225 queues a review
 * only when a file passes, so without this a case whose files passed
 * before the reviewer was switched on never gets a draft.
 */
export function canRequestReview(check: ReadyCheck): boolean {
  if (check.ready || check.signOff.status === 'pending') return false;
  return check.blockers.some(
    (b) => b.code === 'NO_SIGN_OFF' || b.code === 'SIGN_OFF_STALE'
  );
}

/** One bank's extra overview columns (366's desk_overview_extra). */
export interface OverviewExtra {
  bankCode: string;
  primaryName: string | null;
  primaryId: string | null;
  secondName: string | null;
  secondId: string | null;
  toVerify: number;
  ready: number;
}

export type LeadStatus = OverviewRow['alert'] | 'no_second';

export interface LeadOverviewRow extends OverviewRow {
  /** Null when 366 is not applied: the columns are then not shown. */
  extra: OverviewExtra | null;
  status: LeadStatus;
}

/**
 * 220's rows with 366's columns beside them. 220's alert stands; a bank
 * whose alert is none but which has a primary and no second coordinator
 * reads `no_second` (8.7). A bank 220 leaves out (no coordinator holds
 * it and nothing waits in its queue) is added when it has files to
 * verify or ready cases: by 220's own rule that bank has no coordinator.
 */
export function mergeOverview(
  rows: OverviewRow[],
  extra: OverviewExtra[] | null
): LeadOverviewRow[] {
  const byBank = new Map((extra ?? []).map((e) => [e.bankCode, e]));
  const status = (
    alert: OverviewRow['alert'],
    e: OverviewExtra | null
  ): LeadStatus =>
    alert === 'none' && e?.primaryId && !e.secondId ? 'no_second' : alert;
  const merged: LeadOverviewRow[] = rows.map((r) => {
    const e = r.bankCode ? (byBank.get(r.bankCode) ?? null) : null;
    return { ...r, extra: e, status: status(r.alert, e) };
  });
  const shown = new Set(rows.map((r) => r.bankCode));
  const added = (extra ?? [])
    .filter((e) => !shown.has(e.bankCode) && (e.toVerify > 0 || e.ready > 0))
    .map((e): LeadOverviewRow => {
      // By 220's rule nobody holds this bank; should a role linger,
      // the row still reads what its roles say.
      const alert: OverviewRow['alert'] = e.primaryId
        ? 'none'
        : 'no_coordinator';
      return {
        bankCode: e.bankCode,
        bankName: null,
        shortCode: null,
        holders: 0,
        toSort: 0,
        oldestAgeSeconds: null,
        alert,
        extra: e,
        status: status(alert, e),
      };
    });
  // 220 lists the no-bank queue last; keep it last.
  const noBank = merged.filter((r) => r.bankCode === null);
  return [...merged.filter((r) => r.bankCode !== null), ...added, ...noBank];
}
