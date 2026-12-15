'use client';

import { useCallback, useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

import { dmPeers } from '@/lib/chat';

export interface DmPeers {
  /** User ids; null until they are read, and when the read failed. */
  peers: string[] | null;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}

/**
 * Whom this person may message directly under the workspace's rules (143,
 * answered by chat_dm_peers). Every place that offers people to message
 * reads it, and offers nobody while `peers` is null: falling back to
 * everyone would show a person the colleagues the rules keep from them.
 */
export function useDmPeers(
  sb: SupabaseClient,
  accountId: string | null
): DmPeers {
  const [answer, setAnswer] = useState<{
    accountId: string;
    peers: string[] | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!accountId) return;
    let off = false;
    dmPeers(sb, accountId).then(
      (peers) => !off && setAnswer({ accountId, peers }),
      () => !off && setAnswer({ accountId, peers: null })
    );
    return () => {
      off = true;
    };
  }, [sb, accountId, attempt]);
  const retry = useCallback(() => {
    setAnswer(null);
    setAttempt((n) => n + 1);
  }, []);
  const own = answer?.accountId === accountId ? answer : null;
  return {
    peers: own?.peers ?? null,
    loading: !!accountId && !own,
    failed: !!own && own.peers === null,
    retry,
  };
}
