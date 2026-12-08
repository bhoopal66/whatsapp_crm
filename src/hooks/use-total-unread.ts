'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAiAutoReplyLive } from '@/hooks/use-ai-auto-reply-live';
import { useAuth } from '@/hooks/use-auth';
import { sharedBankByConversation } from '@/lib/coordinators/ui';
import { startLiveRead } from '@/lib/realtime/catch-up';
import { scopedChangeBindings } from '@/lib/realtime/scoped-changes';
import {
  countDepartmentUnread,
  countUnreadChats,
  type UnreadCountRow,
} from '@/lib/inbox/unread-counts';
import {
  emptyUnreadMirror,
  unreadMirrorReducer,
  unreadRose,
  type UnreadMirrorAction,
} from '@/lib/inbox/unread-mirror';
import { readPages } from '@/lib/inbox/read-pages';
import { viewerInboxDepartment } from '@/lib/inbox/departments';
import { narrowsToMyChats } from '@/lib/inbox/my-chats';
import { canReceiveCoordinatorShare } from '@/lib/auth/roles';
import type { Conversation } from '@/types';

/**
 * What the counts need of a row: its unread count, which list it is in,
 * and whose it is (a team leader's or admin's Inbox is My chats).
 */
export type UnreadRow = UnreadCountRow & Pick<Conversation, 'id'>;

/** The columns `UnreadRow` reads; the home dashboard's strip reuses them. */
export const UNREAD_ROW_COLUMNS =
  'id, unread_count, campaign_broadcast_id, human_engaged_at, assigned_agent_id, ai_autoreply_disabled, ai_reply_count, chat_tag_id, user_id, channel_id, send_channel_id, personal_owner_id, inbox_department';

export interface UnreadChats {
  /** Unread chats the Inbox lists. */
  inbox: number;
  /** Unread chats the Team inbox lists: every one RLS shows. */
  team: number;
  /** Unread chats the HR inbox lists (migration 192; admins read it). */
  hr: number;
}

/**
 * Conversations with at least one unread inbound message, counted for
 * the sidebar's Inbox and Team inbox entries.
 *
 * The two differ for a team leader and up (`narrowsToMyChats`): RLS
 * hands a leader their team's chats too (migration 044) and an admin
 * everyone's, and /inbox narrows them to My chats
 * (`restrictToUserGroup`), so their Inbox count does the same. For an
 * agent the Inbox already lists all RLS returns.
 *
 * Only chats the Inbox lists count: a campaign chat the bot is
 * answering is in the Campaign inbox instead (migration 067,
 * `inCampaignInbox`), and nobody opens it there to clear its unread
 * count, so counting it would keep the count up for a chat the Inbox
 * does not show.
 *
 * Lives on its own realtime channel (distinct from the inbox page's
 * "inbox-realtime") so both can coexist without sharing state. Mount it
 * once per tab (`UnreadChatsProvider` in the dashboard shell): a second
 * caller would open a second channel on the same topic.
 *
 * `onUnreadRise` hears every realtime event that raises a chat's unread
 * count, i.e. a new customer message (only `bump_conversation_on_inbound`
 * raises it). A read never calls it.
 */
export function useUnreadChats(
  onUnreadRise?: (row: UnreadRow) => void
): UnreadChats {
  const onRiseRef = useRef(onUnreadRise);
  useEffect(() => {
    onRiseRef.current = onUnreadRise;
  });
  const aiLive = useAiAutoReplyLive() === true;
  const { accountId, accountRole, user, department } = useAuth();
  const userId = user?.id ?? null;
  const ownDepartment = viewerInboxDepartment(accountRole, department);
  const narrowed = narrowsToMyChats(accountRole) && !!userId;
  // Chats shared with a leader as a coordinator (migration 133) are in
  // their Inbox too. Read once per workspace, without the Inbox page's
  // live re-read: a share made meanwhile is counted from the next load.
  // Only for a role a share grants to: an admin gets nothing from one.
  const readsShares = narrowed && canReceiveCoordinatorShare(accountRole);
  const [shared, setShared] = useState<{
    accountId: string;
    ids: string[];
  } | null>(null);

  useEffect(() => {
    if (!readsShares || !accountId) return;
    let cancelled = false;
    void (async () => {
      const { data, error } = await createClient().rpc('my_coordinator_shares');
      if (cancelled || error) return;
      setShared({
        accountId,
        // Sorted as the Inbox sorts them, so the cap in
        // `inRestrictedInbox` keeps the same 100 the list asks for.
        ids: [...sharedBankByConversation(data ?? []).keys()].sort(),
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [readsShares, accountId]);
  // Live mirror of the unread rows, so INSERT/UPDATE/DELETE events
  // adjust it without refetching. Replaced, never mutated, so the count
  // below recomputes from state.
  const [rows, setRows] = useState<ReadonlyMap<string, UnreadRow>>(
    () => new Map()
  );

  useEffect(() => {
    // Scoped to the active account (RLS shows nothing else), so Realtime
    // neither checks nor ships other workspaces' rows. Unknown account:
    // no channel at all, never an unfiltered one. A workspace switch
    // changes `accountId`, which tears this down and starts over.
    const bindings = scopedChangeBindings(
      'conversations',
      'account_id',
      accountId
    );
    if (!bindings) return;
    const supabase = createClient();
    // Held here and only copied to state: `onUnreadRise` compares each
    // event with the one before it, and two events between renders would
    // both compare against one render.
    let mirror = emptyUnreadMirror<UnreadRow>();
    let reads = 0;
    const update = (action: UnreadMirrorAction<UnreadRow>) => {
      mirror = unreadMirrorReducer(mirror, action);
      setRows(mirror.rows);
    };

    // The first read, and the catch-up reads (lib/realtime/catch-up.ts).
    // RLS scopes it to the signed-in user automatically — no explicit
    // user_id filter needed here.
    //
    // Only the unread rows: they are all the count is made of, and on a
    // busy account "every conversation" is thousands of rows (and past
    // PostgREST's max-rows, silently truncated) fetched on every page of
    // the app just to show one count. Rows missing from the mirror are
    // read as 0, and the realtime handler below adds any row it sees.
    const live = startLiveRead({
      read: async () => {
        const seq = ++reads;
        mirror = unreadMirrorReducer(mirror, { type: 'readStarted', seq });
        // Paged: one request is cut at 1,000 rows without a word.
        const { rows } = await readPages((from, to) =>
          supabase
            .from('conversations')
            .select(UNREAD_ROW_COLUMNS)
            .gt('unread_count', 0)
            .order('id')
            .range(from, to)
        );
        return { seq, rows: rows as unknown as UnreadRow[] };
      },
      apply: ({ seq, rows: read }) =>
        update({ type: 'readLanded', seq, rows: read }),
    });

    // The topic names the account: removeChannel is async, and a re-run
    // on the same topic would be handed the channel still leaving.
    let channel = supabase.channel(`total-unread-realtime:${accountId}`);
    for (const binding of bindings) {
      channel = channel.on('postgres_changes', binding, (payload) => {
        if (payload.eventType === 'DELETE') {
          const oldId = (payload.old as Partial<Conversation>).id;
          if (oldId) update({ type: 'change', id: oldId, row: null });
          return;
        }
        const row = payload.new as UnreadRow;
        const rose = unreadRose(mirror, row);
        update({ type: 'change', id: row.id, row });
        if (!rose) return;
        try {
          onRiseRef.current?.(row);
        } catch {
          // A listener's failure must never cost the count.
        }
      });
    }
    channel.subscribe(live.onStatus);

    return () => {
      live.stop();
      supabase.removeChannel(channel);
      // A workspace switch must not keep counting the old one's chats
      // until the new read lands.
      setRows(new Map());
    };
  }, [accountId]);

  const sharedIds = shared?.accountId === accountId ? shared.ids : null;

  // Recount — cheap, conversations per user stay small. Until a
  // leader's shares are known, only the chats assigned to them and their
  // own personal chats count towards their Inbox.
  return useMemo(
    () => ({
      ...countUnreadChats(
        rows.values(),
        aiLive,
        narrowed && userId
          ? { userId, sharedConversationIds: sharedIds ?? [] }
          : null,
        userId,
        ownDepartment
      ),
      hr: countDepartmentUnread(rows.values(), aiLive, 'hr'),
    }),
    [rows, aiLive, narrowed, userId, sharedIds, ownDepartment]
  );
}
