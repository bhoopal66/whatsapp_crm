/**
 * The case page's change-check strip (427): a case's findings as the
 * signed-in person may see them. The route reads the rows through the
 * caller's own RLS client (`change_check_findings_select` decides who
 * sees what); this shapes them. Findings hold no text, and neither does
 * this: ids, codes, stage names, counts and dates from `evidence` only.
 * `canDismiss` is a UI hint; `change_check_dismiss` decides.
 */
import { canDismissAnyChangeCheck, type AccountRole } from '@/lib/auth/roles';

import { CHANGE_CHECK_KEYS, type ChangeCheckKey } from './keys';

/** Resolved or dismissed findings shown at most this far back. */
export const CLOSED_FINDINGS_DAYS = 30;
/** Read caps: open findings, then recently closed ones. */
export const OPEN_FINDINGS_MAX = 50;
export const CLOSED_FINDINGS_MAX = 20;

/** The columns the route selects (427's `change_check_findings`). */
export const FINDING_COLUMNS =
  'id, account_id, case_id, check_key, status, maker_user_id, ' +
  'checker_user_id, evidence, created_at, resolved_at, dismissed_by';

export type FindingStatus = 'open' | 'resolved' | 'dismissed';

export interface FindingView {
  id: string;
  checkKey: ChangeCheckKey;
  status: FindingStatus;
  makerUserId: string | null;
  checkerUserId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  dismissedBy: string | null;
  /** The stage the case was moved to (stage checks). */
  toStage: string | null;
  /** Checklist doc keys still requested or rejected (capped at 40). */
  docKeys: string[];
  /** The whole count of missing documents / open tasks. */
  docCount: number | null;
  taskCount: number | null;
  /** The file's doc key (file checks). */
  docKey: string | null;
  expiresOn: string | null;
  passedAt: string | null;
  /** The change was an executed agent proposal (428). */
  viaAgent: boolean;
  canDismiss: boolean;
}

export interface ChangeChecksView {
  open: FindingView[];
  closed: FindingView[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const isKey = (v: unknown): v is ChangeCheckKey =>
  (CHANGE_CHECK_KEYS as readonly unknown[]).includes(v);
const isStatus = (v: unknown): v is FindingStatus =>
  v === 'open' || v === 'resolved' || v === 'dismissed';

/** The earliest `resolved_at` a closed finding may have to be shown. */
export function closedSince(now: Date): string {
  return new Date(
    now.getTime() - CLOSED_FINDINGS_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
}

/**
 * The strip for one case. Rows of another workspace or case are dropped
 * whatever the read answered (tenancy, as the runner does), as are rows
 * with an unknown check or status. Open: newest first; closed: most
 * recently closed first, each list capped.
 */
export function changeChecksView(
  rows: readonly unknown[],
  caller: { userId: string; accountId: string; role: AccountRole },
  caseId: string
): ChangeChecksView {
  const anyOne = canDismissAnyChangeCheck(caller.role);
  const views: FindingView[] = [];
  for (const raw of rows) {
    const r = obj(raw);
    if (!r || r.account_id !== caller.accountId || r.case_id !== caseId)
      continue;
    const id = str(r.id);
    const createdAt = str(r.created_at);
    if (!id || !createdAt || !isKey(r.check_key) || !isStatus(r.status))
      continue;
    const ev = obj(r.evidence) ?? {};
    const maker = str(r.maker_user_id);
    const checker = str(r.checker_user_id);
    views.push({
      id,
      checkKey: r.check_key,
      status: r.status,
      makerUserId: maker,
      checkerUserId: checker,
      createdAt,
      resolvedAt: str(r.resolved_at),
      dismissedBy: str(r.dismissed_by),
      toStage: str(ev.to_stage),
      docKeys: strList(ev.doc_keys),
      docCount: num(ev.doc_count),
      taskCount: num(ev.task_count),
      docKey: str(ev.doc_key),
      expiresOn: str(ev.expires_on),
      passedAt: str(ev.passed_at),
      viaAgent: str(ev.agent_proposal_id) !== null,
      canDismiss:
        r.status === 'open' &&
        (anyOne || maker === caller.userId || checker === caller.userId),
    });
  }
  const open = views
    .filter((v) => v.status === 'open')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, OPEN_FINDINGS_MAX);
  const closed = views
    .filter((v) => v.status !== 'open')
    .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))
    .slice(0, CLOSED_FINDINGS_MAX);
  return { open, closed };
}

/** The route's answer as the strip reads it; null when unreadable. */
export function parseChangeChecks(json: unknown): ChangeChecksView | null {
  const root = obj(json);
  if (!root || !Array.isArray(root.open) || !Array.isArray(root.closed))
    return null;
  const list = (xs: unknown[]) =>
    xs.filter((x): x is FindingView => {
      const f = obj(x);
      return (
        !!f &&
        typeof f.id === 'string' &&
        isKey(f.checkKey) &&
        isStatus(f.status) &&
        typeof f.createdAt === 'string' &&
        Array.isArray(f.docKeys)
      );
    });
  return { open: list(root.open), closed: list(root.closed) };
}
