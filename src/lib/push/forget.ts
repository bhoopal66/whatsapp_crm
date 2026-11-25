// ============================================================
// Forgetting a person's push devices. A device keeps receiving previews
// of customers' messages without a session, so one that was registered
// with a stolen one must go when the password does. The person's own
// browsers register themselves again when they open the app (repair.ts).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

/** Service role. Never throws: the password has been changed already. */
export async function forgetPushDevices(
  admin: SupabaseClient,
  userId: string
): Promise<void> {
  try {
    const { error } = await admin
      .from('push_subscriptions')
      .delete()
      .eq('user_id', userId);
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error(
      `[push] the devices of ${userId} could not be removed:`,
      err instanceof Error ? err.message : err
    );
  }
}
