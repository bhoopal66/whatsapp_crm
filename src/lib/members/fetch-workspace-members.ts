import type { SupabaseClient } from '@supabase/supabase-js';

import { isBankGuest } from '@/lib/auth/roles';
import type { Profile } from '@/types';

/**
 * The active workspace's staff, as the members list of every screen
 * reads it (one shared cache entry, `membersCacheKey`): every profile of
 * the account by name, never a bank guest.
 *
 * Throws on a failed read, and must: `cachedQuery` drops a rejected
 * load, so the next screen asks again. A loader that answered [] was
 * cached, and every screen read "nobody works here" for the whole TTL
 * (colleagues shown as "Unknown agent", an empty assign list, a
 * broadcast wizard that could name nobody).
 */
export async function fetchWorkspaceMembers(
  db: SupabaseClient,
  accountId: string
): Promise<Profile[]> {
  const { data, error } = await db
    .from('profiles')
    .select('*')
    .eq('account_id', accountId)
    .order('full_name');
  if (error) {
    console.error('Failed to fetch profiles:', error);
    throw error;
  }
  return ((data as Profile[] | null) ?? []).filter(
    (p) => !isBankGuest(p.account_role)
  );
}
