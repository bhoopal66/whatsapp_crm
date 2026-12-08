'use client';

import { Suspense } from 'react';

import { InboxPageInner } from '../inbox/page';

/**
 * Team inbox — every conversation RLS hands a team leader, admin or
 * owner, personal chats included.
 *
 * Same screen as /inbox, one flag apart: /inbox is My chats for them
 * (`narrowsToMyChats`), this one shows everything the database will
 * give them, which for a leader is their team's work (migration 044)
 * and for an admin or owner the whole account's.
 */
export default function TeamInboxPage() {
  return (
    <Suspense fallback={null}>
      <InboxPageInner teamView />
    </Suspense>
  );
}
