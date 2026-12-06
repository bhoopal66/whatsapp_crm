/**
 * Which of these calls and chats the caller's own client (RLS) shows:
 * `pbx_can_view_call` for calls, the conversations policies for chats.
 * agent_review_candidates runs as definer, so the routes narrow its
 * answer with this, and a leader is never offered, nor can save a
 * review of, a conversation they could not open. Null when the read
 * failed (fail closed: offer nothing).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export interface VisibleTargets {
  calls: Set<string>;
  chats: Set<string>;
}

export async function visibleReviewTargets(
  rls: SupabaseClient,
  ids: { calls: string[]; chats: string[] }
): Promise<VisibleTargets | null> {
  const read = async (table: 'calls' | 'conversations', list: string[]) => {
    if (!list.length) return new Set<string>();
    const { data, error } = await rls.from(table).select('id').in('id', list);
    if (error) return null;
    return new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
  };
  const [calls, chats] = await Promise.all([
    read('calls', ids.calls),
    read('conversations', ids.chats),
  ]);
  return calls && chats ? { calls, chats } : null;
}
