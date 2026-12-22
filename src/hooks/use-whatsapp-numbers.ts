'use client';

// ============================================================
// The account's WhatsApp numbers, and which of them the signed-in
// user is allocated to (migration 060) — as the browser may see them,
// no credentials.
//
// Both are slow-moving reference data (they change when an admin edits
// Settings → WhatsApp → Numbers, which drops these keys), so they go
// through `cachedQuery`. Keys name the question including the account
// and, for allocations, the user — see lib/client-cache.ts.
// ============================================================

import { useEffect, useMemo, useState } from 'react';

import { createClient } from '@/lib/supabase/client';
import { cachedQuery, invalidateCached } from '@/lib/client-cache';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import type { WhatsAppProvider } from '@/lib/whatsapp/channels';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import type { NumberLoads } from '@/lib/whatsapp/spread';

export interface AccountNumber {
  id: string;
  provider: WhatsAppProvider;
  label: string | null;
  /** Whapi and OpenWA: the connected phone number. Meta: the WABA id. */
  waba_id: string | null;
  phone_number_id: string;
  is_primary: boolean;
  status: string;
  /** A person's own OpenWA number (migration 190). */
  is_personal: boolean;
  /** The personal number's owner; null on company numbers. */
  user_id: string | null;
  /** Limited by an admin (314): nobody allocated = owners and admins. */
  access_restricted: boolean;
}

/**
 * The numbers through the cache. A failed read throws, so it is never
 * remembered as "no numbers" for the rest of the TTL.
 */
export function readAccountNumbers(
  accountId: string
): Promise<AccountNumber[]> {
  return cachedQuery(`whatsapp-channels:${accountId}`, 60_000, async () => {
    // Every row, not just `connected` ones — `loadChannels`
    // server-side doesn't filter by status either, and callers use
    // this to predict what the server will actually do.
    const { data, error } = await createClient()
      .from('whatsapp_config')
      .select(
        'id, provider, label, waba_id, phone_number_id, is_primary, status, is_personal, user_id, access_restricted'
      )
      .eq('account_id', accountId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    return (data ?? []) as AccountNumber[];
  });
}

/**
 * Every number on the account, oldest first; null until loaded. A read
 * that fails keeps the numbers already shown (empty when there are none).
 *
 * `refreshKey` re-reads whenever it changes, still through the cache.
 * The inbox stays mounted for a whole shift, and `status` is what warns
 * an agent that a number has dropped (the health monitor keeps it
 * current). A read that happened only on mount would miss the drop.
 */
export function useAccountNumbers(
  enabled = true,
  refreshKey?: string | number
): AccountNumber[] | null {
  const { accountId } = useAuth();
  const [numbers, setNumbers] = useState<AccountNumber[] | null>(null);

  useEffect(() => {
    if (!accountId || !enabled) return;
    let cancelled = false;
    readAccountNumbers(accountId)
      .catch(() => null)
      .then((rows) => {
        if (!cancelled) setNumbers((shown) => rows ?? shown ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, enabled, refreshKey]);

  return numbers;
}

/**
 * The ids `useMyNumberIds` returns: the allocated numbers plus the
 * caller's own personal number (190), whose chats they see without any
 * allocation row.
 */
export function mergeMyNumberIds(
  allocatedIds: readonly string[],
  personalIds: readonly string[]
): string[] {
  return [...new Set([...allocatedIds, ...personalIds])];
}

/**
 * Ids of the numbers the signed-in user is allocated to, plus their own
 * personal number; null until loaded.
 */
export function useMyNumberIds(): string[] | null {
  const { accountId, user } = useAuth();
  const userId = user?.id ?? null;
  const [ids, setIds] = useState<string[] | null>(null);

  useEffect(() => {
    if (!accountId || !userId) return;
    let cancelled = false;
    cachedQuery(
      `whatsapp-allocations:${accountId}:${userId}`,
      60_000,
      async () => {
        const supabase = createClient();
        const [alloc, personal] = await Promise.all([
          supabase
            .from('whatsapp_channel_members')
            .select('config_id')
            .eq('account_id', accountId)
            .eq('user_id', userId),
          supabase
            .from('whatsapp_config')
            .select('id')
            .eq('account_id', accountId)
            .eq('is_personal', true)
            .eq('user_id', userId),
        ]);
        return mergeMyNumberIds(
          ((alloc.data ?? []) as Array<{ config_id: string }>).map(
            (r) => r.config_id
          ),
          ((personal.data ?? []) as Array<{ id: string }>).map((r) => r.id)
        );
      }
    )
      .catch(() => [] as string[])
      .then((rows) => {
        if (!cancelled) setIds(rows);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, userId]);

  return ids;
}

/**
 * The number a provider-pinned send from the Contact screen will use.
 * Mirrors `pickByProvider` server-side: the thread's own number, then
 * one the user is allocated to, then the default, then the oldest.
 */
export function predictNumber(
  numbers: AccountNumber[],
  provider: WhatsAppProvider,
  preferIds: ReadonlyArray<string | null | undefined>
): AccountNumber | null {
  // A new chat starts on a company number, never on a personal one (190).
  const candidates = numbers.filter(
    (n) => n.provider === provider && !n.is_personal
  );
  if (candidates.length === 0) return null;
  for (const id of preferIds) {
    const hit = id ? candidates.find((n) => n.id === id) : undefined;
    if (hit) return hit;
  }
  return candidates.find((n) => n.is_primary) ?? candidates[0];
}

/**
 * Every allocation on the account (who is on which number); null until
 * loaded. The thread's number picker needs all of them, not just the
 * user's own, to tell a shared number (nobody on it) from someone
 * else's — see `usableNumbers`.
 */
export function useAllNumberAllocations(): Array<{
  config_id: string;
  user_id: string;
}> | null {
  const { accountId } = useAuth();
  const [rows, setRows] = useState<Array<{
    config_id: string;
    user_id: string;
  }> | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    cachedQuery(`whatsapp-allocations:${accountId}:all`, 60_000, async () => {
      const { data } = await createClient()
        .from('whatsapp_channel_members')
        .select('config_id, user_id')
        .eq('account_id', accountId);
      return (data ?? []) as Array<{ config_id: string; user_id: string }>;
    })
      .catch(() => [] as Array<{ config_id: string; user_id: string }>)
      .then((r) => {
        if (!cancelled) setRows(r);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  return rows;
}

/** Who is writing, for the rules on which numbers they may use. */
export interface NumberWriter {
  userId: string | null;
  isAdmin: boolean;
  /** Every allocation on the account; null until loaded. */
  allocations: ReadonlyArray<{ config_id: string; user_id: string }> | null;
}

export function useNumberWriter(): NumberWriter {
  const { user, accountRole } = useAuth();
  const allocations = useAllNumberAllocations();
  const userId = user?.id ?? null;
  const isAdmin = !!accountRole && hasMinRole(accountRole, 'admin');
  return useMemo(
    () => ({ userId, isAdmin, allocations }),
    [userId, isAdmin, allocations]
  );
}

/**
 * How busy each phone is, for a chat that has no number yet (466). Null until
 * loaded, and while the phones do not share new chats. The counts move all
 * day: read again whenever `refreshKey` changes, at most twice a minute.
 */
export function useNumberLoads(
  enabled: boolean,
  refreshKey: string | number
): NumberLoads | null {
  const { accountId } = useAuth();
  const [loads, setLoads] = useState<NumberLoads | null>(null);

  useEffect(() => {
    if (!accountId || !enabled) return;
    let cancelled = false;
    void cachedQuery(`whatsapp-number-load:${accountId}`, 30_000, () =>
      loadNumberLoads(createClient(), accountId)
    ).then((read) => {
      if (!cancelled) setLoads(read);
    });
    return () => {
      cancelled = true;
    };
  }, [accountId, enabled, refreshKey]);

  return loads;
}

/** What a chat without a number starts from, besides who writes. */
export interface NewChatStart {
  loads: NumberLoads | null;
  /**
   * The number the sending rules name for the chats staff start (`inbox`),
   * which comes before the sharing. Null: none, or not loaded.
   */
  ruleId: string | null;
}

export function useNewChatStart(
  enabled: boolean,
  refreshKey: string | number
): NewChatStart {
  const { accountId } = useAuth();
  const loads = useNumberLoads(enabled, refreshKey);
  const [ruleId, setRuleId] = useState<string | null>(null);

  useEffect(() => {
    if (!accountId || !enabled) return;
    let cancelled = false;
    void cachedQuery(`whatsapp-inbox-rule:${accountId}`, 60_000, async () => {
      const { data, error } = await createClient()
        .from('whatsapp_routes')
        .select('config_id')
        .eq('account_id', accountId)
        .eq('surface', 'inbox')
        .maybeSingle();
      if (error) throw error;
      return (data as { config_id: string } | null)?.config_id ?? null;
    })
      .catch(() => null)
      .then((id) => {
        if (!cancelled) setRuleId(id);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, enabled, refreshKey]);

  return useMemo(() => ({ loads, ruleId }), [loads, ruleId]);
}

/** After a chat was started, or the sending rules changed. */
export function forgetNumberLoads(): void {
  invalidateCached('whatsapp-number-load:');
  invalidateCached('whatsapp-inbox-rule:');
}
