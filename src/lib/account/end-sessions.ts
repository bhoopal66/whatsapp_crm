// ============================================================
// Ending every session of a login (migration 399): after an admin sets
// a member's password, and when a deactivation bans the login. A token
// already issued lasts until it expires; nothing can refresh it.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Service role. Never throws: the change that called it has happened
 * already and stands either way. Returns whether the sessions ended.
 */
export async function endMemberSessions(
  admin: SupabaseClient,
  userId: string,
  label: string
): Promise<boolean> {
  try {
    const { error } = await admin.rpc('end_member_sessions', {
      p_user_id: userId,
    });
    if (error) throw new Error(`${error.code ?? ''} ${error.message}`.trim());
    return true;
  } catch (err) {
    console.error(
      `[${label}] the sessions of ${userId} were not ended:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}
