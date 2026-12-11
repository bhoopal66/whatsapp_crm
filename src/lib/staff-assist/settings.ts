/**
 * Reading and setting the workspace's staff-assistant switch (420).
 * It is its own switch, `inbox_assistant_settings.staff_assistant_enabled`,
 * not the inbox Assistant's (343). Reads go through the caller's client
 * (members read it under RLS); the only writer is
 * `staff_assistant_set_enabled()`, which checks admin+ of the ACTIVE
 * account in SQL. A read that fails is treated as off: the assistant
 * fails closed.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { SetSwitchResult } from '@/lib/chat-assist/settings';

/** Mirrors 420's column default: a workspace starts with it off. */
export const STAFF_ASSIST_DEFAULT_ENABLED = false;

/** The switch as stored: only an explicit `true` is on. */
function enabledFrom(row: unknown, key: string): boolean {
  if (!row || typeof row !== 'object') return STAFF_ASSIST_DEFAULT_ENABLED;
  return (row as Record<string, unknown>)[key] === true;
}

export async function readStaffAssistEnabled(
  db: SupabaseClient,
  accountId: string
): Promise<boolean> {
  try {
    const { data, error } = await db
      .from('inbox_assistant_settings')
      .select('staff_assistant_enabled')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error) {
      console.error(
        `[staff-assist] switch read failed (${error.code ?? '-'}); treated as off`
      );
      return false;
    }
    return enabledFrom(data, 'staff_assistant_enabled');
  } catch {
    console.error('[staff-assist] switch read threw; treated as off');
    return false;
  }
}

export async function setStaffAssistEnabled(
  db: SupabaseClient,
  enabled: boolean
): Promise<SetSwitchResult> {
  const { data, error } = await db.rpc('staff_assistant_set_enabled', {
    p_enabled: enabled,
  });
  if (error)
    return {
      ok: false,
      reason: error.code === '42501' ? 'forbidden' : 'error',
    };
  return { ok: true, enabled: enabledFrom(data, 'enabled') };
}
