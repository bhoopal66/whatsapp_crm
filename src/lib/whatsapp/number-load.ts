import type { SupabaseClient } from '@supabase/supabase-js';

import { isMissingFunction } from '@/lib/team-activity/db-errors';

import { LINKED_DEVICE_PROVIDERS } from './channel-management';
import { parseNumberLoads, type NumberLoads } from './spread';

/** Throws when they cannot be read. Without 466 nothing is shared. */
export async function readNumberLoads(
  db: Pick<SupabaseClient, 'rpc'>,
  accountId: string
): Promise<NumberLoads | null> {
  const { data, error } = await db.rpc('wa_number_load', {
    p_account: accountId,
  });
  if (isMissingFunction(error)) return null;
  if (error) throw new Error(error.message);
  return parseNumberLoads(data);
}

/**
 * What each phone number did today, for spread.ts. Null: new work is not
 * shared, or the figures could not be read, and the default number does it as
 * before 466: a message must not fail over who is the least busy.
 */
export async function loadNumberLoads(
  db: Pick<SupabaseClient, 'rpc'>,
  accountId: string
): Promise<NumberLoads | null> {
  try {
    return await readNumberLoads(db, accountId);
  } catch (err) {
    console.error(
      '[whatsapp] how busy the numbers are could not be read; the default number does the new work:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/**
 * The phone a chat last went over, whoever wrote, for a chat on the official
 * number whose next message belongs on a phone. Shared anew for each message,
 * a flow's questions would come from one number after the other. Null: none.
 * The send and the customer's page read it alike. Throws when it cannot.
 */
export async function readLastPhone(
  db: SupabaseClient,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await db
    .from('messages')
    .select('channel_id')
    .eq('conversation_id', conversationId)
    .neq('status', 'failed')
    .in('provider', [...LINKED_DEVICE_PROVIDERS])
    .not('channel_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data?.channel_id as string | null | undefined) ?? null;
}
