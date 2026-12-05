// ============================================================
// Reads behind /api/v1/calls/{id} and its transcript: one call as the
// API may see it, its transcript's state, and the standing of the
// member a key reads transcripts on behalf of.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { CALL_COLUMNS } from './calls';

type Row = Record<string, unknown>;

/** A customer call of this account that is not erased, or null. */
export async function readApiCall(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<Row | null> {
  const { data, error } = await db
    .from('calls')
    .select(CALL_COLUMNS)
    .eq('id', id)
    .eq('account_id', accountId)
    .neq('direction', 'internal')
    .is('erased_at', null)
    .maybeSingle();
  if (error) throw error;
  return (data as Row | null) ?? null;
}

export type TranscriptStatus = 'none' | 'working' | 'done' | 'failed';

export interface TranscriptRow {
  status: 'working' | 'done' | 'failed';
  body: string | null;
  language: string | null;
  error: string | null;
}

/** The call's transcript row (service role), or null when there is none. */
export async function readTranscript(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<TranscriptRow | null> {
  const { data, error } = await db
    .from('call_transcripts')
    .select('status, body, language, error')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .maybeSingle();
  // Before 357 the table is missing: there is no transcript.
  if (error) return null;
  return (data as TranscriptRow | null) ?? null;
}

/**
 * What a client may know without reading the text. A recording that
 * playback refuses (held, a bank's number) has a rotating 'unplayable'
 * row; to the client that is a call with no transcript, as in the app.
 */
export function statusOf(row: TranscriptRow | null): TranscriptStatus {
  if (!row || (row.status === 'failed' && row.error === 'unplayable'))
    return 'none';
  if (row.status === 'done' && !row.body) return 'none';
  return row.status;
}

export async function transcriptStatus(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<TranscriptStatus> {
  return statusOf(await readTranscript(db, accountId, callId));
}

/**
 * Whether the member who created a key still sees every call of the
 * workspace: an active owner or admin, or a call reviewer (198). A key
 * reads transcripts on that standing; the access-log guard alone would
 * also accept an agent, who sees only their own calls.
 */
export async function creatorSeesAllCalls(
  db: SupabaseClient,
  accountId: string,
  userId: string | null
): Promise<boolean> {
  if (!userId) return false;
  const { data, error } = await db
    .from('profiles')
    .select('account_role, may_review_all_calls')
    .eq('account_id', accountId)
    .eq('user_id', userId)
    .is('deactivated_at', null)
    .maybeSingle();
  if (error) throw error;
  if (!data) return false;
  const p = data as { account_role: string; may_review_all_calls?: boolean };
  return (
    p.account_role === 'owner' ||
    p.account_role === 'admin' ||
    (p.account_role !== 'bank_guest' && p.may_review_all_calls === true)
  );
}
