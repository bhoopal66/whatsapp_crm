import type { AccountContext } from '@/lib/auth/account';
import { SESSION_COLUMNS, type SessionRow } from '@/lib/notetaker/sessions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session through the caller's RLS client: null when it is not
 * theirs to read (its sender, or an owner/admin of its workspace) or is
 * another workspace's. Every service-role step comes after this.
 */
export async function loadVisibleSession(
  ctx: Pick<AccountContext, 'supabase' | 'accountId'>,
  id: string
): Promise<SessionRow | null> {
  if (!UUID.test(id)) return null;
  const { data, error } = await ctx.supabase
    .from('notetaker_sessions')
    .select(SESSION_COLUMNS)
    .eq('account_id', ctx.accountId)
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return (data as SessionRow | null) ?? null;
}
