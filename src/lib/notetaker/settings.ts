/**
 * The workspace's note-taker settings (notetaker_settings, migration 359):
 * read and written only here, on the service role, by routes that have
 * already required an admin. The Vexa key is encrypted by the app and
 * never leaves the server: the screens see `hasKey` only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt, encrypt } from '@/lib/whatsapp/encryption';

import { vexaBaseUrl } from './vexa';

export const DEFAULT_BOT_NAME = 'Notetaker';

export interface NotetakerSettings {
  enabled: boolean;
  vexaUrl: string | null;
  /** Decrypted; null when none is saved (or it cannot be decrypted). */
  apiKey: string | null;
  botName: string;
}

/** What a screen may see. */
export interface NotetakerSettingsView {
  enabled: boolean;
  vexaUrl: string | null;
  hasKey: boolean;
  botName: string;
}

export const toView = (s: NotetakerSettings): NotetakerSettingsView => ({
  enabled: s.enabled,
  vexaUrl: s.vexaUrl,
  hasKey: !!s.apiKey,
  botName: s.botName,
});

/** Ready to send a bot: switched on, with a server and a key. */
export const isReady = (
  s: NotetakerSettings
): s is NotetakerSettings & { vexaUrl: string; apiKey: string } =>
  s.enabled && !!s.vexaUrl && !!s.apiKey;

export async function loadNotetakerSettings(
  admin: SupabaseClient,
  accountId: string
): Promise<NotetakerSettings> {
  const { data, error } = await admin
    .from('notetaker_settings')
    .select('enabled, vexa_url, api_key_encrypted, bot_name')
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    enabled: boolean;
    vexa_url: string | null;
    api_key_encrypted: string | null;
    bot_name: string | null;
  } | null;
  let apiKey: string | null = null;
  if (row?.api_key_encrypted) {
    try {
      apiKey = decrypt(row.api_key_encrypted);
    } catch {
      // A key from another ENCRYPTION_KEY reads as none: save it again.
      apiKey = null;
    }
  }
  return {
    enabled: row?.enabled === true,
    vexaUrl: row?.vexa_url ?? null,
    apiKey,
    botName: row?.bot_name?.trim() || DEFAULT_BOT_NAME,
  };
}

export interface SettingsInput {
  enabled?: boolean;
  vexaUrl?: string | null;
  /** undefined: keep the saved key; null: remove it; a string: replace. */
  apiKey?: string | null;
  botName?: string;
}

/** The PUT body checked; a string error when it is not acceptable. */
export function parseSettingsInput(raw: unknown): SettingsInput | string {
  if (!raw || typeof raw !== 'object') return 'invalid_body';
  const o = raw as Record<string, unknown>;
  const out: SettingsInput = {};
  if (o.enabled !== undefined) {
    if (typeof o.enabled !== 'boolean') return 'invalid_enabled';
    out.enabled = o.enabled;
  }
  if (o.vexaUrl !== undefined) {
    if (o.vexaUrl === null || o.vexaUrl === '') out.vexaUrl = null;
    else if (typeof o.vexaUrl !== 'string' || !vexaBaseUrl(o.vexaUrl))
      return 'invalid_url';
    else out.vexaUrl = vexaBaseUrl(o.vexaUrl);
  }
  if (o.apiKey !== undefined) {
    if (o.apiKey === null || o.apiKey === '') out.apiKey = null;
    else if (
      typeof o.apiKey !== 'string' ||
      o.apiKey.trim().length < 8 ||
      o.apiKey.length > 500
    )
      return 'invalid_key';
    else out.apiKey = o.apiKey.trim();
  }
  if (o.botName !== undefined) {
    if (
      typeof o.botName !== 'string' ||
      !o.botName.trim() ||
      o.botName.trim().length > 100
    )
      return 'invalid_bot_name';
    out.botName = o.botName.trim();
  }
  return out;
}

/**
 * Whether a save drops the saved key. The key belongs to the server it
 * was entered for: a new address without a new key in the same save
 * removes it. Otherwise an admin could point the address at a server of
 * their own and have the next test or bot call send the key there, and
 * the key never leaves the server (the screens see `hasKey` only).
 */
export function dropsSavedKey(
  savedUrl: string | null,
  input: SettingsInput
): boolean {
  return (
    input.vexaUrl !== undefined &&
    input.apiKey === undefined &&
    (input.vexaUrl ?? null) !== (savedUrl ?? null)
  );
}

export async function saveNotetakerSettings(
  admin: SupabaseClient,
  accountId: string,
  userId: string,
  input: SettingsInput
): Promise<void> {
  const row: Record<string, unknown> = {
    account_id: accountId,
    updated_at: new Date().toISOString(),
    updated_by: userId,
  };
  if (input.vexaUrl !== undefined && input.apiKey === undefined) {
    const { data: saved, error: readError } = await admin
      .from('notetaker_settings')
      .select('vexa_url')
      .eq('account_id', accountId)
      .maybeSingle();
    if (readError) throw readError;
    if (dropsSavedKey((saved?.vexa_url as string | null) ?? null, input))
      row.api_key_encrypted = null;
  }
  if (input.enabled !== undefined) row.enabled = input.enabled;
  if (input.vexaUrl !== undefined) row.vexa_url = input.vexaUrl;
  if (input.apiKey !== undefined)
    row.api_key_encrypted =
      input.apiKey === null ? null : encrypt(input.apiKey);
  if (input.botName !== undefined) row.bot_name = input.botName;
  const { error } = await admin
    .from('notetaker_settings')
    .upsert(row, { onConflict: 'account_id' });
  if (error) throw error;
}
