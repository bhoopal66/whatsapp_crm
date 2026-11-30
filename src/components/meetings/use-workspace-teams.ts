'use client';

import { useEffect, useState } from 'react';

import { useAuth } from '@/hooks/use-auth';
import {
  cachedQuery,
  REFERENCE_CACHE_TTL_MS,
  teamsCacheKey,
} from '@/lib/client-cache';
import { createClient } from '@/lib/supabase/client';
import type { TeamWithPeople } from '@/lib/teams/team-invitees';

/**
 * The active workspace's teams with their people, for the "add a whole
 * team" invite pickers. `teams` and `team_members` are readable by any
 * staff of the workspace (RLS); empty on a failed read, which only
 * hides the picker.
 */
export function useWorkspaceTeams(): TeamWithPeople[] {
  const { accountId } = useAuth();
  const [teams, setTeams] = useState<TeamWithPeople[]>([]);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    (async () => {
      const data = await cachedQuery(
        teamsCacheKey(accountId),
        REFERENCE_CACHE_TTL_MS,
        async () => {
          const { data, error } = await createClient()
            .from('teams')
            .select('id, name, leader_user_id, team_members(user_id)')
            .eq('account_id', accountId)
            .order('name');
          if (error) {
            console.error('Failed to fetch teams:', error);
            return [] as TeamWithPeople[];
          }
          return (data as TeamWithPeople[] | null) ?? [];
        }
      ).catch(() => [] as TeamWithPeople[]);
      if (!cancelled) setTeams(data);
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  return teams;
}
