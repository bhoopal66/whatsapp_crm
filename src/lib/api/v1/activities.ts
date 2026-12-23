// ============================================================
// The sales activity log in the public API (migration 472), read and
// checked without I/O. The routes read and write the rows; this parses
// a request and shapes a row.
//
// An activity names its deal and customer by id, its kind, when it
// happened, a title and an optional summary, and who logged it: a
// person, or null when it came through the API.
// ============================================================

import {
  ACTIVITY_KINDS,
  ACTIVITY_SUMMARY_MAX,
  ACTIVITY_TITLE_MAX,
  checkActivity,
  isActivityKind,
  type ActivityDraft,
  type ActivityKind,
} from '@/lib/pipelines/activities';
import type { ApiPerson, People } from './deals';
import { zonedInstant } from './list-filters';

export const ACTIVITY_COLUMNS =
  'id, deal_id, contact_id, kind, occurred_at, title, summary, created_by, created_at';

export interface ApiActivity {
  id: string;
  deal_id: string | null;
  contact_id: string | null;
  kind: ActivityKind;
  occurred_at: string;
  title: string;
  summary: string | null;
  /** The person who logged it in the app; null when it came through the API. */
  logged_by: ApiPerson | null;
  created_at: string;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** A row in the shape the API answers; null for a row with an unknown kind. */
export function serializeActivity(r: Row, people: People): ApiActivity | null {
  if (!isActivityKind(r.kind)) return null;
  const by = str(r.created_by);
  return {
    id: r.id as string,
    deal_id: str(r.deal_id),
    contact_id: str(r.contact_id),
    kind: r.kind,
    occurred_at: r.occurred_at as string,
    title: r.title as string,
    summary: str(r.summary),
    logged_by: by
      ? { user_id: by, name: people.nameOfUser.get(by) ?? null }
      : null,
    created_at: r.created_at as string,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ActivityCreate = ActivityDraft & {
  deal_id: string | null;
  contact_id: string | null;
};

const PROBLEMS = {
  kind: `'kind' must be one of ${ACTIVITY_KINDS.join(', ')}`,
  title: `'title' is required, at most ${ACTIVITY_TITLE_MAX} characters`,
  summary: `'summary' must be text of at most ${ACTIVITY_SUMMARY_MAX} characters`,
  occurred_at:
    "'occurred_at' must be an ISO 8601 time with a time zone, not in the future",
} as const;

/**
 * The body of POST /api/v1/activities:
 *   { kind, occurred_at, title, summary?, deal_id?, contact_id? }
 * At least one of deal_id and contact_id. The route checks that they
 * are this workspace's and name one customer.
 */
export function parseActivityCreate(
  body: unknown,
  now: number = Date.now()
): { ok: true; activity: ActivityCreate } | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const known = new Set([
    'kind',
    'occurred_at',
    'title',
    'summary',
    'deal_id',
    'contact_id',
  ]);
  const extra = Object.keys(b).find((k) => !known.has(k));
  if (extra) return { ok: false, message: `'${extra}' is not a field` };

  if (b.title !== undefined && typeof b.title !== 'string')
    return { ok: false, message: PROBLEMS.title };
  if (
    b.summary !== undefined &&
    b.summary !== null &&
    typeof b.summary !== 'string'
  )
    return { ok: false, message: PROBLEMS.summary };
  const at =
    typeof b.occurred_at === 'string' ? zonedInstant(b.occurred_at) : null;
  if (!at) return { ok: false, message: PROBLEMS.occurred_at };

  const ids: Record<'deal_id' | 'contact_id', string | null> = {
    deal_id: null,
    contact_id: null,
  };
  for (const key of ['deal_id', 'contact_id'] as const) {
    const v = b[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !UUID.test(v))
      return { ok: false, message: `'${key}' must be a uuid` };
    ids[key] = v;
  }
  if (!ids.deal_id && !ids.contact_id)
    return { ok: false, message: "Give 'deal_id', 'contact_id' or both" };

  const checked = checkActivity(
    {
      kind: b.kind,
      title: b.title as string | undefined,
      summary: b.summary as string | null | undefined,
      occurredAt: at,
    },
    now
  );
  if (!checked.ok) return { ok: false, message: PROBLEMS[checked.problem] };
  return { ok: true, activity: { ...checked.draft, ...ids } };
}
