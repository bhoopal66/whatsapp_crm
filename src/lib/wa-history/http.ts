// ============================================================
// Shared pieces of the /api/contacts/[id]/wa-history routes
// (migration 400). Server-only.
//
// Every route reads the contact through the CALLER's RLS client first:
// one they cannot see, or one outside their ACTIVE account, is 404, and
// nothing after that (least of all a service-role call) runs.
// ============================================================

import { NextResponse } from 'next/server';

import type { AccountContext } from '@/lib/auth/account';

export const NO_STORE = { 'Cache-Control': 'no-store' };

/** `{ error: code }`, never cached. */
export function refuse(code: string, status: number): NextResponse {
  return NextResponse.json({ error: code }, { status, headers: NO_STORE });
}

/** The ImportRow of the API contract. */
export const IMPORT_COLUMNS =
  'id, status, source, error_code, message_count, inserted_count, duplicate_count, media_count, media_missing_count, chat_name, created_at, started_at, finished_at';

/** The MessageRow of the API contract: every column but `raw` (and the
 *  internal media hash, account and import ids). */
export const MESSAGE_LIST_COLUMNS =
  'id, wa_key_id, from_me, sent_at, sender, kind, body, caption, media_path, media_mime, media_size, media_name, media_missing, reply_to_key_id, quoted_text, reactions';

/** Every wa_history_messages column but `raw`: the CSV export's header. */
export const MESSAGE_CSV_COLUMNS = [
  'id',
  'import_id',
  'account_id',
  'contact_id',
  'wa_key_id',
  'from_me',
  'sent_at',
  'sender',
  'kind',
  'body',
  'caption',
  'media_path',
  'media_mime',
  'media_size',
  'media_name',
  'media_sha256',
  'media_missing',
  'thumb_path',
  'reply_to_key_id',
  'quoted_text',
  'reactions',
  'created_at',
] as const;

/** Declared upload sizes, the sidecar's own limits (bytes). */
export const STAGED_SIZE_MAX = {
  backup: 1024 ** 3,
  key_file: 1024,
  wa_db: 256 * 1024 ** 2,
  media: 4 * 1024 ** 3,
} as const;

/** The contact number's digits when it can name a WhatsApp chat (6–15
 *  digits), else null: the route answers 400 no_phone. */
export function phoneDigitsOf(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits.length < 6 || digits.length > 15 ? null : digits;
}

/**
 * The contact as the caller's RLS shows it, in the active account; null
 * when hidden or another account's (the route answers 404).
 */
export async function loadVisibleContact<
  T extends { id: string; account_id: string },
>(
  ctx: Pick<AccountContext, 'supabase' | 'accountId'>,
  id: string,
  columns = 'id, account_id'
): Promise<T | null> {
  const { data, error } = await ctx.supabase
    .from('contacts')
    .select(columns)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`contacts read: ${error.code}`);
  const row = data as T | null;
  return row && row.account_id === ctx.accountId ? row : null;
}

/** A keyset cursor `<sent_at>|<id>` (or a bare ISO time). */
export interface HistoryCursor {
  at: string;
  id: string | null;
}

const CURSOR_TIME = /^[0-9T:.+\- Z]{10,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseCursor(value: string): HistoryCursor | null {
  const [at, id, extra] = value.split('|');
  if (extra !== undefined) return null;
  if (!CURSOR_TIME.test(at) || Number.isNaN(Date.parse(at))) return null;
  if (id === undefined) return { at, id: null };
  return UUID.test(id) ? { at, id } : null;
}

export function cursorOf(row: { sent_at: string; id: string }): string {
  return `${row.sent_at}|${row.id}`;
}

/**
 * The PostgREST condition for rows past `cursor` in `(sent_at, id)`
 * order: older (`lt`) for the list, newer (`gt`) for the export. The
 * time is double-quoted: it carries `:` and `+`.
 */
export function keysetCondition(
  cursor: HistoryCursor & { id: string },
  op: 'lt' | 'gt'
): string {
  const at = `"${cursor.at}"`;
  return `sent_at.${op}.${at},and(sent_at.eq.${at},id.${op}.${cursor.id})`;
}

/**
 * `q` as a quoted PostgREST ilike value: `%`, `_` and `\` typed by the
 * person are matched literally (LIKE escapes), then `"` and `\` are
 * escaped for the quoting so a comma or parenthesis in the search cannot
 * change the filter. A `*` in the search matches any one character: it
 * becomes an unescaped `_`. PostgREST replaces every `*` in a like/ilike
 * value with `%` before Postgres sees it and offers no way to escape one,
 * so an escaped `\*` would arrive as `\%` (a literal percent sign) and a
 * search for `2*3` would find `2%3` and never `2*3`. A literal `*` cannot
 * be expressed through this operator; `_` is the closest pattern that
 * cannot miss it.
 */
export function ilikeValue(q: string): string {
  const pattern = `%${q.replace(/[\\%_*]/g, (c) => (c === '*' ? '_' : `\\${c}`))}%`;
  return `"${pattern.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}
