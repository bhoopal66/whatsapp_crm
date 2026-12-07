'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAuth } from '@/hooks/use-auth';
import {
  cachedQuery,
  invalidateCached,
  membersCacheKey,
  REFERENCE_CACHE_TTL_MS,
} from '@/lib/client-cache';
import { fetchWorkspaceMembers } from '@/lib/members/fetch-workspace-members';
import { resolveMeetingTimeZone } from '@/lib/meetings/schedule';
import { staffAvatarUrl } from '@/lib/media/staff-avatar';
import { createClient } from '@/lib/supabase/client';
import type { Profile } from '@/types';

/**
 * The active workspace's staff, for the invitee picker and for naming
 * the host and invitees. Same cache key, query and shape as the inbox's
 * assign dropdown and the pipelines screen (a bank guest is never
 * listed), so the screens share one round trip.
 */
export function useWorkspaceMembers(): {
  members: Profile[];
  /** The last read failed: `members` is empty because nobody could be
   *  listed, not because nobody is there. */
  failed: boolean;
  /** Ask again now, past the cache: the caller has learned the list is
   *  out of date (the database refused someone it still listed). The
   *  list on screen stays until the answer is in; a re-read that fails
   *  empties it and sets `failed`. Only this hook instance re-reads. */
  refresh: () => void;
  /** auth user id → display name. */
  nameOf: (userId: string) => string | null;
  /** auth user id → avatar picture, when they set one. */
  avatarOf: (userId: string) => string | null;
} {
  const { accountId } = useAuth();
  const [members, setMembers] = useState<Profile[]>([]);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    (async () => {
      let data: Profile[] = [];
      let ok = true;
      try {
        data = await cachedQuery(
          membersCacheKey(accountId),
          REFERENCE_CACHE_TTL_MS,
          // Throws on a failed read, so the cache drops it and the next
          // screen asks again.
          () => fetchWorkspaceMembers(createClient(), accountId)
        );
      } catch {
        ok = false;
      }
      if (cancelled) return;
      setMembers(data);
      setFailed(!ok);
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, round]);

  const refresh = useCallback(() => {
    if (accountId) invalidateCached(membersCacheKey(accountId));
    setRound((n) => n + 1);
  }, [accountId]);

  const nameOf = useMemo(() => {
    const byUser = new Map(
      members.map((p) => [p.user_id, p.full_name || p.email])
    );
    return (userId: string) => byUser.get(userId) ?? null;
  }, [members]);

  const avatarOf = useMemo(() => {
    const byUser = new Map(members.map((p) => [p.user_id, p.avatar_url]));
    return (userId: string) => staffAvatarUrl(byUser.get(userId));
  }, [members]);

  return { members, failed, refresh, nameOf, avatarOf };
}

const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The zone meeting times are shown and entered in: the account's saved
 * one (Team activity settings; `team_activity_limits` is readable by
 * every member), else the viewer's. The viewer's until the read lands,
 * and on a failed read: the zone is presentation only.
 */
export function useMeetingTimeZone(): string {
  const { accountId } = useAuth();
  const [saved, setSaved] = useState<unknown>(null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    cachedQuery(
      `account-time-zone:${accountId}`,
      REFERENCE_CACHE_TTL_MS,
      async () => {
        const { data, error } = await createClient().rpc(
          'team_activity_limits',
          { p_account: accountId }
        );
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : null;
        return (row as { timezone?: unknown } | null)?.timezone ?? null;
      }
    )
      .then((zone) => {
        if (!cancelled) setSaved(zone);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  return resolveMeetingTimeZone(saved, viewerZone());
}
