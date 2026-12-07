// ============================================================
// What may be known about a call's transcript BEFORE its access-log
// row exists (docs/agents/pbx.md: a transcript is read only after a
// `transcript` access-log row). The text is never selected here: the
// state columns, and whether a non-empty body exists, decided in the
// query. The text itself is read after `logRecordingAccess`.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export interface TranscriptState {
  status: 'working' | 'done' | 'failed';
  language: string | null;
  error: string | null;
}

/** The state of a call's transcript (service role), or null when there is none. */
export async function readTranscriptState(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<TranscriptState | null> {
  const { data, error } = await db
    .from('call_transcripts')
    .select('status, language, error')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .maybeSingle();
  // Before 357 the table is missing: there is no transcript.
  if (error) return null;
  return (data as TranscriptState | null) ?? null;
}

/** Whether a done transcript has a non-empty body; the body is not loaded. */
export async function transcriptHasBody(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('call_transcripts')
    .select('call_id')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .eq('status', 'done')
    .not('body', 'is', null)
    .neq('body', '')
    .maybeSingle();
  // A failed check is "no text", never text.
  if (error) return false;
  return Boolean(data);
}

/**
 * The text. Call this only AFTER `logRecordingAccess(..., 'transcript')`
 * accepted the read; null when there is none (an erasure since included).
 */
export async function readTranscriptText(
  db: SupabaseClient,
  accountId: string,
  callId: string
): Promise<{ body: string; language: string | null } | null> {
  const { data, error } = await db
    .from('call_transcripts')
    .select('status, body, language')
    .eq('call_id', callId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as {
    status: string;
    body: string | null;
    language: string | null;
  };
  return row.status === 'done' && row.body
    ? { body: row.body, language: row.language }
    : null;
}
