// ============================================================
// Query-string filters for GET /api/v1/conversations and
// GET /api/v1/contacts, read and checked without I/O. The routes apply
// them to their queries; a bad value is a 400 before any query, never a
// silently unfiltered list.
// ============================================================

import { isLeadSource, LEAD_SOURCES } from '@/lib/leads/lead-source';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A full ISO 8601 date and time with its zone, and nothing else.
// `Date.parse` alone is far looser: it reads "x+0400" as the year 0400
// (an unfiltered list) and "12/05/2026" month-first, and lets
// 30 February roll over into March.
const ISO_ZONED =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;

export type Parsed<T> =
  { ok: true; filters: T } | { ok: false; message: string };

type Refused = { ok: false; message: string };

/** The parameter's one value, or null when absent. A parameter given
 *  twice is refused: picking the first would answer a different
 *  question from the one asked. */
function one(
  params: URLSearchParams,
  key: string
): { ok: true; value: string | null } | Refused {
  const all = params.getAll(key);
  if (all.length > 1)
    return { ok: false, message: `'${key}' must be given once` };
  return { ok: true, value: all.length ? all[0] : null };
}

/** The instant as ISO in UTC, or null when the text is not a real
 *  date and time with a zone. Every v1 field or filter that takes a
 *  time uses it (calls, tasks), not `Date.parse`. */
export function zonedInstant(v: string): string | null {
  const m = ISO_ZONED.exec(v);
  if (!m) return null;
  const [year, month, day, hour, minute] = m.slice(1, 6).map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const zone = m[8];
  // Postgres takes years 1000-9999 written this way; the rest would
  // be a 500 from the query rather than a 400 here.
  if (year < 1000 || month < 1 || month > 12) return null;
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate())
    return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const zh = Number(digits.slice(0, 2));
    const zm = Number(digits.slice(2));
    if (zh > 14 || zm > 59 || (zh === 14 && zm > 0)) return null;
  }
  const normalised =
    `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:` +
    `${m[6] ?? '00'}${m[7] ?? ''}` +
    (zone === 'Z' ? 'Z' : `${zone.slice(0, 3)}:${zone.slice(-2)}`);
  const at = Date.parse(normalised);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** A uuid, or the word `none` for "not set". */
type IdOrNone = string | 'none';

function idOrNone(
  params: URLSearchParams,
  key: string
): { ok: true; value?: IdOrNone } | Refused {
  const got = one(params, key);
  if (!got.ok) return got;
  const v = got.value;
  if (v === null) return { ok: true };
  if (v === 'none' || UUID.test(v)) return { ok: true, value: v };
  return { ok: false, message: `'${key}' must be a uuid or none` };
}

function instant(
  params: URLSearchParams,
  key: string
): { ok: true; value?: string } | Refused {
  const got = one(params, key);
  if (!got.ok) return got;
  if (got.value === null) return { ok: true };
  const value = zonedInstant(got.value);
  if (value === null)
    return {
      ok: false,
      message: `'${key}' must be an ISO 8601 time with a time zone`,
    };
  return { ok: true, value };
}

function bool(
  params: URLSearchParams,
  key: string
): { ok: true; value?: boolean } | Refused {
  const got = one(params, key);
  if (!got.ok) return got;
  const v = got.value;
  if (v === null) return { ok: true };
  if (v === 'true' || v === 'false') return { ok: true, value: v === 'true' };
  return { ok: false, message: `'${key}' must be true or false` };
}

export const CONVERSATION_STATUSES = ['open', 'pending', 'closed'] as const;

export interface ConversationFilters {
  /** One of the three states a chat can be in. */
  status?: (typeof CONVERSATION_STATUSES)[number];
  contact_id?: string;
  /** The assigned agent's user id, or 'none' for unassigned chats. */
  assigned_to?: IdOrNone;
  /** A main chat tag id, or 'none' for untagged chats. */
  chat_tag_id?: IdOrNone;
  chat_sub_tag_id?: string;
  /** last_message_at at or after this instant. */
  last_message_since?: string;
  /** true: chats with unread customer messages. */
  unread?: boolean;
}

export function parseConversationFilters(
  params: URLSearchParams
): Parsed<ConversationFilters> {
  const f: ConversationFilters = {};
  // `status` is plain text with a CHECK in the database, so a misspelt
  // value was no error there: it matched nothing and answered an empty
  // page, which reads as "no chats".
  const statusGot = one(params, 'status');
  if (!statusGot.ok) return statusGot;
  if (statusGot.value !== null) {
    const status = CONVERSATION_STATUSES.find((s) => s === statusGot.value);
    if (!status)
      return {
        ok: false,
        message: `'status' must be one of ${CONVERSATION_STATUSES.join(', ')}`,
      };
    f.status = status;
  }
  const contactGot = one(params, 'contact_id');
  if (!contactGot.ok) return contactGot;
  if (contactGot.value !== null) {
    if (!UUID.test(contactGot.value))
      return { ok: false, message: "'contact_id' must be a uuid" };
    f.contact_id = contactGot.value;
  }
  const a = idOrNone(params, 'assigned_to');
  if (!a.ok) return a;
  if (a.value) f.assigned_to = a.value;
  const t = idOrNone(params, 'chat_tag_id');
  if (!t.ok) return t;
  if (t.value) f.chat_tag_id = t.value;
  const subGot = one(params, 'chat_sub_tag_id');
  if (!subGot.ok) return subGot;
  const sub = subGot.value;
  if (sub !== null) {
    if (!UUID.test(sub))
      return { ok: false, message: "'chat_sub_tag_id' must be a uuid" };
    f.chat_sub_tag_id = sub;
  }
  const since = instant(params, 'last_message_since');
  if (!since.ok) return since;
  if (since.value) f.last_message_since = since.value;
  const unread = bool(params, 'unread');
  if (!unread.ok) return unread;
  if (unread.value !== undefined) f.unread = unread.value;
  return { ok: true, filters: f };
}

export interface ContactFilters {
  opted_out?: boolean;
  lead_source?: string;
  /** created_at at or after this instant. */
  created_since?: string;
}

export function parseContactFilters(
  params: URLSearchParams
): Parsed<ContactFilters> {
  const f: ContactFilters = {};
  const o = bool(params, 'opted_out');
  if (!o.ok) return o;
  if (o.value !== undefined) f.opted_out = o.value;
  const lsGot = one(params, 'lead_source');
  if (!lsGot.ok) return lsGot;
  const ls = lsGot.value;
  if (ls !== null) {
    if (!isLeadSource(ls))
      return {
        ok: false,
        message: `'lead_source' must be one of ${LEAD_SOURCES.join(', ')}`,
      };
    f.lead_source = ls;
  }
  const since = instant(params, 'created_since');
  if (!since.ok) return since;
  if (since.value) f.created_since = since.value;
  return { ok: true, filters: f };
}

/** A real calendar date `YYYY-MM-DD` (no rollover), or null. */
function calendarDay(v: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const [year, month, day] = m.slice(1).map(Number);
  if (year < 1000 || month < 1 || month > 12) return null;
  if (day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate())
    return null;
  return v;
}

function day(
  params: URLSearchParams,
  key: string
): { ok: true; value?: string } | Refused {
  const got = one(params, key);
  if (!got.ok) return got;
  if (got.value === null) return { ok: true };
  const value = calendarDay(got.value);
  if (value === null)
    return { ok: false, message: `'${key}' must be a date (YYYY-MM-DD)` };
  return { ok: true, value };
}

export interface DealFilters {
  /** expected_close_date on or after this date. */
  close_from?: string;
  /** expected_close_date on or before this date. */
  close_to?: string;
  /** updated_at at or after this instant. */
  updated_since?: string;
  /** stage_entered_at before this instant: deals sitting in their stage
   *  since then. Deals with no recorded time (before 416) are left out. */
  stage_entered_before?: string;
  /** closed_at at or after this instant: deals won or lost since then. */
  closed_since?: string;
}

/** Date filters for GET /api/v1/deals (the id filters stay in the route). */
export function parseDealFilters(params: URLSearchParams): Parsed<DealFilters> {
  const f: DealFilters = {};
  const from = day(params, 'close_from');
  if (!from.ok) return from;
  if (from.value) f.close_from = from.value;
  const to = day(params, 'close_to');
  if (!to.ok) return to;
  if (to.value) f.close_to = to.value;
  if (f.close_from && f.close_to && f.close_from > f.close_to)
    return { ok: false, message: "'close_from' must not be after 'close_to'" };
  const since = instant(params, 'updated_since');
  if (!since.ok) return since;
  if (since.value) f.updated_since = since.value;
  const entered = instant(params, 'stage_entered_before');
  if (!entered.ok) return entered;
  if (entered.value) f.stage_entered_before = entered.value;
  const closed = instant(params, 'closed_since');
  if (!closed.ok) return closed;
  if (closed.value) f.closed_since = closed.value;
  return { ok: true, filters: f };
}

export interface TaskFilters {
  /** due_at before this instant (overdue: now). Tasks with no due time are left out. */
  due_before?: string;
  /** due_at at or after this instant. */
  due_after?: string;
}

/** Date filters for GET /api/v1/tasks (the id filters stay in the route). */
export function parseTaskFilters(params: URLSearchParams): Parsed<TaskFilters> {
  const f: TaskFilters = {};
  const before = instant(params, 'due_before');
  if (!before.ok) return before;
  if (before.value) f.due_before = before.value;
  const after = instant(params, 'due_after');
  if (!after.ok) return after;
  if (after.value) f.due_after = after.value;
  if (f.due_before && f.due_after && f.due_after >= f.due_before)
    return { ok: false, message: "'due_after' must be before 'due_before'" };
  return { ok: true, filters: f };
}

export interface ActivityFilters {
  /** occurred_at at or after this instant. */
  since?: string;
  /** occurred_at before this instant. */
  until?: string;
}

/** Date filters for GET /api/v1/activities (the id and kind filters stay in the route). */
export function parseActivityFilters(
  params: URLSearchParams
): Parsed<ActivityFilters> {
  const f: ActivityFilters = {};
  const since = instant(params, 'since');
  if (!since.ok) return since;
  if (since.value) f.since = since.value;
  const until = instant(params, 'until');
  if (!until.ok) return until;
  if (until.value) f.until = until.value;
  if (f.since && f.until && f.since >= f.until)
    return { ok: false, message: "'since' must be before 'until'" };
  return { ok: true, filters: f };
}
