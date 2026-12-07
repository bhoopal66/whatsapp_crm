// ============================================================
// Reads behind /api/v1/calls/{id} and its transcript: one call as the
// API may see it, its transcript's state, and the standing of the
// member a key reads transcripts on behalf of.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  readTranscriptState,
  transcriptHasBody,
} from '@/lib/pbx/transcript-state';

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

/**
 * What a client may know without reading the text. A recording that
 * playback refuses (held, a bank's number) has a rotating 'unplayable'
 * row; to the client that is a call with no transcript, as in the app.
 * The text is never loaded here (no access-log row exists for this
 * read): whether a done transcript has any is asked in the query.
 */
export async function transcriptStatus(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<TranscriptStatus> {
  const state = await readTranscriptState(db, accountId, callId);
  if (!state || (state.status === 'failed' && state.error === 'unplayable'))
    return 'none';
  if (
    state.status === 'done' &&
    !(await transcriptHasBody(db, accountId, callId))
  )
    return 'none';
  return state.status;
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
