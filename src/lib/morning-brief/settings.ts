/**
 * Whether the morning brief (453) is on in a workspace. Read with the
 * service role, by account id; a missing row, or any failure to read it,
 * means off. The brief's paid and sensitive steps (building a brief on
 * demand, customer voice notes sent to the speech service) run only while
 * it is on. Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export async function morningBriefEnabled(
  admin: SupabaseClient,
  accountId: string
): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from('morning_brief_settings')
      .select('enabled')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      console.error(
        '[morning-brief] switch read failed:',
        error.code ?? error.message
      );
      return false;
    }
    return (data as { enabled?: unknown } | null)?.enabled === true;
  } catch {
    return false;
  }
}
