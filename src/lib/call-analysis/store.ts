/**
 * Reading and saving a call's analysis (migration 402), on the service
 * role: no client may touch the table. A caller acting for a person has
 * already read the call through their RLS and written the call_access_log
 * 'transcript' row (the route does both); the automatic call reviews
 * (agent-reviews/auto-run.ts) only save, for nobody. Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { CallAnalysis } from './report';
import type { StoredCallAnalysis } from './view';

const COLUMNS = 'insights, coaching, locale, created_at';

/**
 * Whether the call has a saved analysis. The analysis itself is not
 * loaded: it is the transcript in other words, so its content is read
 * only after the `transcript` access-log row, like the text
 * (lib/pbx/transcript-state.ts). A route asks this first because
 * "nothing saved" logs no read. A failed check is "none", never content.
 */
export async function hasCallAnalysis(
  service: SupabaseClient,
  call: { id: string; account_id: string }
): Promise<boolean> {
  const { data, error } = await service
    .from('call_analyses')
    .select('call_id')
    .eq('call_id', call.id)
    .eq('account_id', call.account_id)
    .maybeSingle();
  if (error) {
    console.error('[call-analysis] exists check failed:', error.code);
    return false;
  }
  return Boolean(data);
}

/**
 * The saved analysis, or null (none yet, or 402 not applied). Call this
 * only AFTER the `transcript` access-log row is written.
 */
export async function readCallAnalysis(
  service: SupabaseClient,
  call: { id: string; account_id: string }
): Promise<StoredCallAnalysis | null> {
  const { data, error } = await service
    .from('call_analyses')
    .select(COLUMNS)
    .eq('call_id', call.id)
    .eq('account_id', call.account_id)
    .maybeSingle();
  if (error) {
    console.error('[call-analysis] read failed:', error.code);
    return null;
  }
  return (data as StoredCallAnalysis | null) ?? null;
}

export type SaveResult = 'saved' | 'no_transcript' | 'failed';

/**
 * Saves (or replaces) the call's analysis. A transcript deleted in the
 * meantime fails the foreign key: `no_transcript`, nothing kept.
 */
export async function saveCallAnalysis(
  service: SupabaseClient,
  args: {
    callId: string;
    accountId: string;
    /** Who asked for it; null for the automatic call reviews (413). */
    userId: string | null;
    analysis: CallAnalysis;
    locale: string;
    model: string | null;
  }
): Promise<{ result: SaveResult; row: StoredCallAnalysis | null }> {
  const { analysis } = args;
  const { data, error } = await service
    .from('call_analyses')
    .upsert(
      {
        call_id: args.callId,
        account_id: args.accountId,
        insights: analysis.insights,
        coaching: analysis.coaching,
        agent_score: analysis.coaching?.score ?? null,
        locale: args.locale,
        model: args.model ? args.model.slice(0, 100) : null,
        created_by: args.userId,
        created_at: new Date().toISOString(),
      },
      { onConflict: 'call_id' }
    )
    .select(COLUMNS)
    .single();
  if (error) {
    if (error.code === '23503') return { result: 'no_transcript', row: null };
    console.error('[call-analysis] save failed:', error.code);
    return { result: 'failed', row: null };
  }
  return { result: 'saved', row: data as StoredCallAnalysis };
}
