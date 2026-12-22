import type { SupabaseClient } from '@supabase/supabase-js';

import { parseNumberLoads, type NumberLoads } from './spread';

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
    const { data, error } = await db.rpc('wa_number_load', {
      p_account: accountId,
    });
    if (error) throw new Error(error.message);
    return parseNumberLoads(data);
  } catch (err) {
    console.error(
      '[whatsapp] how busy the numbers are could not be read; the default number does the new work:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}
