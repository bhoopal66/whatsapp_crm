'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

import { openDm } from '@/lib/chat';

import { useChatWorkspaceContext } from './chat-context';

/**
 * Opens (or reopens) the DM with `memberIds` and goes to it; a refusal
 * (143's rules, checked again by the server) is shown as a message.
 */
export function useOpenDm(onOpened?: () => void) {
  const router = useRouter();
  const ws = useChatWorkspaceContext();
  const [busy, setBusy] = useState(false);
  const open = async (memberIds: string[]) => {
    if (!ws.accountId || memberIds.length === 0 || busy) return;
    setBusy(true);
    try {
      const id = await openDm(ws.sb, { accountId: ws.accountId, memberIds });
      await ws.reloadChannels();
      onOpened?.();
      router.push(`/chat/${id}`);
    } catch (err) {
      ws.fail(err);
      setBusy(false);
    }
  };
  return { open, busy };
}
