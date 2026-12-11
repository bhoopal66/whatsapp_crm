// ============================================================
// Broadcast campaigns in the public API (docs/public-api.md): what a
// key may read of a campaign, and the list's filters. Read without I/O.
//
// A campaign is read as its log line: name, template, status, when it
// was (or will be) sent, and the counts the database trigger keeps
// (migrations 003/005). Never its recipients or their numbers: a list
// of who was messaged is the customers' data, read per contact.
// ============================================================

import type { ApiScope } from '@/lib/api-keys/scopes';
import { hasScope } from '@/lib/api-keys/scopes';
import { zonedInstant } from './list-filters';

/** The columns a key reads, for the list and GET /broadcasts/{id}. */
export const BROADCAST_COLUMNS =
  'id, name, template_name, template_language, status, scheduled_at, total_recipients, sent_count, delivered_count, read_count, replied_count, failed_count, reply_assignee_id, created_at, updated_at';

/** migration 301's broadcasts_status_check. */
export const BROADCAST_STATUSES = [
  'draft',
  'scheduled',
  'sending',
  'sent',
  'failed',
  'stopped',
] as const;

/** Either scope reads campaigns: a key that launches one can follow it. */
export const BROADCAST_READ_SCOPES: readonly ApiScope[] = [
  'broadcasts:read',
  'broadcasts:send',
];

export function mayReadBroadcasts(granted: readonly string[]): boolean {
  return BROADCAST_READ_SCOPES.some((s) => hasScope(granted, s));
}

export interface BroadcastFilters {
  status?: (typeof BROADCAST_STATUSES)[number];
  /** created_at at or after this instant. */
  since?: string;
}

export type ParsedBroadcastFilters =
  { ok: true; filters: BroadcastFilters } | { ok: false; message: string };

/** The list's filters. A repeated or bad value is refused, never ignored. */
export function parseBroadcastFilters(
  params: URLSearchParams
): ParsedBroadcastFilters {
  const f: BroadcastFilters = {};
  for (const key of ['status', 'since']) {
    if (params.getAll(key).length > 1)
      return { ok: false, message: `'${key}' must be given once` };
  }
  const status = params.get('status');
  if (status !== null) {
    if (!(BROADCAST_STATUSES as readonly string[]).includes(status))
      return {
        ok: false,
        message: `'status' must be one of ${BROADCAST_STATUSES.join(', ')}`,
      };
    f.status = status as BroadcastFilters['status'];
  }
  const since = params.get('since');
  if (since !== null) {
    const at = zonedInstant(since);
    if (!at)
      return {
        ok: false,
        message: "'since' must be an ISO 8601 time with a time zone",
      };
    f.since = at;
  }
  return { ok: true, filters: f };
}
