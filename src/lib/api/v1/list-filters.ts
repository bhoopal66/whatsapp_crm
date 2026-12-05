// ============================================================
// Query-string filters for GET /api/v1/conversations and
// GET /api/v1/contacts, read and checked without I/O. The routes apply
// them to their queries; a bad value is a 400 before any query, never a
// silently unfiltered list.
// ============================================================

import { isLeadSource, LEAD_SOURCES } from '@/lib/leads/lead-source';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZONED = /([zZ]|[+-]\d\d:?\d\d)$/;

export type Parsed<T> =
  { ok: true; filters: T } | { ok: false; message: string };

/** A uuid, or the word `none` for "not set". */
type IdOrNone = string | 'none';

function idOrNone(
  params: URLSearchParams,
  key: string
): { ok: true; value?: IdOrNone } | { ok: false; message: string } {
  const v = params.get(key);
  if (v === null) return { ok: true };
  if (v === 'none' || UUID.test(v)) return { ok: true, value: v };
  return { ok: false, message: `'${key}' must be a uuid or none` };
}

function instant(
  params: URLSearchParams,
  key: string
): { ok: true; value?: string } | { ok: false; message: string } {
  const v = params.get(key);
  if (v === null) return { ok: true };
  if (!ZONED.test(v) || !Number.isFinite(Date.parse(v)))
    return {
      ok: false,
      message: `'${key}' must be an ISO 8601 time with a time zone`,
    };
  return { ok: true, value: new Date(Date.parse(v)).toISOString() };
}

function bool(
  params: URLSearchParams,
  key: string
): { ok: true; value?: boolean } | { ok: false; message: string } {
  const v = params.get(key);
  if (v === null) return { ok: true };
  if (v === 'true' || v === 'false') return { ok: true, value: v === 'true' };
  return { ok: false, message: `'${key}' must be true or false` };
}

export interface ConversationFilters {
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
  const a = idOrNone(params, 'assigned_to');
  if (!a.ok) return a;
  if (a.value) f.assigned_to = a.value;
  const t = idOrNone(params, 'chat_tag_id');
  if (!t.ok) return t;
  if (t.value) f.chat_tag_id = t.value;
  const sub = params.get('chat_sub_tag_id');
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
  const ls = params.get('lead_source');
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
