// ============================================================
// Phone calls in the public API (migration 089, docs/public-api.md).
//
// What a key may see of a call is its log line: who, when, how long,
// how it ended, the outcome the agent picked, and the customer, chat
// and deal it belongs to. Never:
//   * the recording or any URL to it (a recording URL embeds a live PBX
//     token, docs/agents/pbx.md);
//   * the agent's call note (`calls.notes`), kept out like chat notes;
//   * calls between colleagues (direction 'internal'), which are not
//     customer calls;
//   * an erased call (a customer's erasure or the retention period).
// The transcript is a separate, logged read (calls:transcripts).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import type { ApiPerson, People } from './deals';
import { zonedInstant } from './list-filters';

/** No `notes`, no `meta`, no PBX ids: only what the API answers. */
export const CALL_COLUMNS =
  'id, direction, status, disposition, remote_number, did_number, user_id, contact_id, conversation_id, deal_id, started_at, answered_at, ended_at, ring_seconds, talk_seconds, recording_state, created_at';

export const CALL_DIRECTIONS = ['inbound', 'outbound'] as const;
export const CALL_STATUSES = [
  'ringing',
  'in_progress',
  'answered',
  'no_answer',
  'busy',
  'voicemail',
  'abandoned',
  'failed',
] as const;

/** A call that rang out with nobody taking it, from the customer's side. */
export const MISSED_STATUSES = [
  'no_answer',
  'busy',
  'voicemail',
  'abandoned',
] as const;

export interface ApiCall {
  id: string;
  direction: 'inbound' | 'outbound';
  status: string;
  /** missed: an inbound call nobody answered. */
  missed: boolean;
  /** The outcome the agent picked, or null. */
  disposition: string | null;
  /** The customer's number. */
  remote_number: string | null;
  /** Our number the call came in on or went out from. */
  our_number: string | null;
  /** Our side of the call: the extension's person. */
  agent: ApiPerson | null;
  contact_id: string | null;
  conversation_id: string | null;
  deal_id: string | null;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  ring_seconds: number | null;
  talk_seconds: number | null;
  /** Whether a recording exists and can be transcribed: none, pending, fetched, held, failed. */
  recording: string;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const NO_PERSONAL: ReadonlySet<string> = new Set();

/**
 * The ids among `ids` that are a staff member's personal chat. The API
 * never names one, and a call row can still point at one: linking
 * stopped in 311 (`pbx_link_call_contact`), which did not unlink the
 * calls linked before it. When the read fails every id counts as
 * personal: a missing link is the safe answer.
 */
export async function personalConversationIds(
  db: SupabaseClient,
  accountId: string,
  ids: readonly (string | null | undefined)[]
): Promise<ReadonlySet<string>> {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (wanted.length === 0) return NO_PERSONAL;
  const { data, error } = await db
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .in('id', wanted)
    .not('personal_owner_id', 'is', null);
  if (error) {
    console.error('[api/v1/calls] personal chat check failed:', error.code);
    return new Set(wanted);
  }
  return new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
}

export function serializeCall(
  c: Row,
  people: People,
  personal: ReadonlySet<string> = NO_PERSONAL
): ApiCall {
  const direction = c.direction === 'outbound' ? 'outbound' : 'inbound';
  const conversationId = str(c.conversation_id);
  const status = String(c.status ?? '');
  const agent = str(c.user_id);
  return {
    id: c.id as string,
    direction,
    status,
    missed:
      direction === 'inbound' &&
      (MISSED_STATUSES as readonly string[]).includes(status),
    disposition: str(c.disposition),
    remote_number: str(c.remote_number),
    our_number: str(c.did_number),
    agent: agent
      ? { user_id: agent, name: people.nameOfUser.get(agent) ?? null }
      : null,
    contact_id: str(c.contact_id),
    conversation_id:
      conversationId && personal.has(conversationId) ? null : conversationId,
    deal_id: str(c.deal_id),
    started_at: c.started_at as string,
    answered_at: str(c.answered_at),
    ended_at: str(c.ended_at),
    ring_seconds: num(c.ring_seconds),
    talk_seconds: num(c.talk_seconds),
    recording: str(c.recording_state) ?? 'none',
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CallFilters {
  contact_id?: string;
  conversation_id?: string;
  deal_id?: string;
  /** An auth user id: the calls of that person's extension. */
  agent?: string;
  direction?: (typeof CALL_DIRECTIONS)[number];
  status?: (typeof CALL_STATUSES)[number];
  /** Inbound calls nobody answered. */
  missed?: boolean;
  /** started_at at or after this instant. */
  since?: string;
  /** started_at before this instant. */
  until?: string;
}

export type ParsedCallFilters =
  { ok: true; filters: CallFilters } | { ok: false; message: string };

/** The list's filters, from the query string. Unknown keys are ignored. */
export function parseCallFilters(params: URLSearchParams): ParsedCallFilters {
  const f: CallFilters = {};
  for (const key of [
    'contact_id',
    'conversation_id',
    'deal_id',
    'agent',
  ] as const) {
    const v = params.get(key);
    if (v === null) continue;
    if (!UUID.test(v)) return { ok: false, message: `'${key}' must be a uuid` };
    f[key] = v;
  }
  const direction = params.get('direction');
  if (direction !== null) {
    if (!(CALL_DIRECTIONS as readonly string[]).includes(direction))
      return { ok: false, message: "'direction' must be inbound or outbound" };
    f.direction = direction as CallFilters['direction'];
  }
  const status = params.get('status');
  if (status !== null) {
    if (!(CALL_STATUSES as readonly string[]).includes(status))
      return {
        ok: false,
        message: `'status' must be one of ${CALL_STATUSES.join(', ')}`,
      };
    f.status = status as CallFilters['status'];
  }
  const missed = params.get('missed');
  if (missed !== null) {
    if (missed !== 'true' && missed !== 'false')
      return { ok: false, message: "'missed' must be true or false" };
    f.missed = missed === 'true';
  }
  for (const key of ['since', 'until'] as const) {
    const v = params.get(key);
    if (v === null) continue;
    // Strict: `Date.parse` reads "x+0400" as the year 400, which would
    // answer an unfiltered list.
    const at = zonedInstant(v);
    if (!at)
      return {
        ok: false,
        message: `'${key}' must be an ISO 8601 time with a time zone`,
      };
    f[key] = at;
  }
  return { ok: true, filters: f };
}
