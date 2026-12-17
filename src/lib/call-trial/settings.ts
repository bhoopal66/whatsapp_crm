/**
 * The trial's Together key (call_trial_settings, migration 448): read and
 * written only here, on the service role, by routes that have already
 * required an admin. Encrypted by the app; it never leaves the server: the
 * page is told only that one is saved and since when.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt, encrypt } from '@/lib/whatsapp/encryption';

export interface TrialKey {
  /** Null when none is saved, or it cannot be read any more. */
  key: string | null;
  savedAt: string | null;
}

export async function loadTrialKey(
  db: SupabaseClient,
  accountId: string
): Promise<TrialKey> {
  const { data, error } = await db
    .from('call_trial_settings')
    .select('api_key_encrypted, key_saved_at')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    api_key_encrypted: string | null;
    key_saved_at: string | null;
  } | null;
  if (!row?.api_key_encrypted) return { key: null, savedAt: null };
  try {
    return { key: decrypt(row.api_key_encrypted), savedAt: row.key_saved_at };
  } catch {
    // Encrypted under another ENCRYPTION_KEY: it has to be entered again.
    return { key: null, savedAt: null };
  }
}

/** Null removes it. */
export async function saveTrialKey(
  db: SupabaseClient,
  accountId: string,
  userId: string,
  key: string | null
): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await db.from('call_trial_settings').upsert(
    {
      account_id: accountId,
      api_key_encrypted: key === null ? null : encrypt(key),
      key_saved_at: key === null ? null : now,
      updated_by: userId,
      updated_at: now,
    },
    { onConflict: 'account_id' }
  );
  if (error) throw error;
}

/** What a person pasted, or null when it cannot be a key. */
export function readKeyInput(raw: unknown): string | null {
  const key = typeof raw === 'string' ? raw.trim() : '';
  return /^[\x21-\x7e]{16,500}$/.test(key) ? key : null;
}
