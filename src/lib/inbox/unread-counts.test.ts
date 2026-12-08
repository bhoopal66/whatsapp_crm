import { describe, expect, it } from 'vitest';

import { countUnreadChats, type UnreadCountRow } from './unread-counts';

const row = (
  id: string,
  extra: Partial<UnreadCountRow> = {}
): UnreadCountRow => ({
  id,
  unread_count: 1,
  ...extra,
});

describe('countUnreadChats', () => {
  it('counts the same set for both lists when nothing narrows', () => {
    const rows = [row('a'), row('b', { user_id: 'someone' })];
    expect(countUnreadChats(rows, false, null)).toEqual({ inbox: 2, team: 2 });
  });

  it('leaves read rows out of both', () => {
    expect(
      countUnreadChats([row('a', { unread_count: 0 })], false, null)
    ).toEqual({ inbox: 0, team: 0 });
  });

  it('narrows the Inbox to My chats: assigned, own personal, shared', () => {
    const rows = [
      row('owned', { user_id: 'u9' }),
      row('held', { assigned_agent_id: 'u9' }),
      row('personal', { personal_owner_id: 'u9', assigned_agent_id: 'u9' }),
      row('shared'),
      row('team', { user_id: 'u2', assigned_agent_id: 'u2' }),
    ];
    expect(
      countUnreadChats(
        rows,
        false,
        { userId: 'u9', sharedConversationIds: ['shared'] },
        'u9'
      )
    ).toEqual({ inbox: 3, team: 5 });
  });

  it("counts an admin's owned, unassigned company chat in team only", () => {
    const narrowing = { userId: 'me', sharedConversationIds: [] };
    expect(
      countUnreadChats(
        [row('inbound', { user_id: 'me', assigned_agent_id: undefined })],
        false,
        narrowing,
        'me'
      )
    ).toEqual({ inbox: 0, team: 1 });
    expect(
      countUnreadChats(
        [row('mine', { user_id: 'other', assigned_agent_id: 'me' })],
        false,
        narrowing,
        'me'
      )
    ).toEqual({ inbox: 1, team: 1 });
    expect(
      countUnreadChats(
        [
          row('theirs', {
            user_id: 'hr',
            personal_owner_id: 'hr',
            assigned_agent_id: 'hr',
          }),
        ],
        false,
        narrowing,
        'me'
      )
    ).toEqual({ inbox: 0, team: 1 });
  });

  it('leaves a campaign chat the bot is answering out of both', () => {
    const campaign = row('c', {
      campaign_broadcast_id: 'b1',
      ai_reply_count: 1,
    });
    expect(countUnreadChats([campaign], true, null)).toEqual({
      inbox: 0,
      team: 0,
    });
  });
});

describe('personal chats (migration 191)', () => {
  const mine = row('mine', {
    user_id: 'me',
    personal_owner_id: 'me',
    assigned_agent_id: 'me',
  });
  const theirs = row('theirs', { user_id: 'hr', personal_owner_id: 'hr' });
  const company = row('company', { user_id: 'me' });

  it("counts someone else's personal chat in the Team inbox only", () => {
    expect(
      countUnreadChats([mine, theirs, company], false, null, 'me')
    ).toEqual({ inbox: 2, team: 3 });
  });

  it('keeps it out of a narrowed My chats too, even when shared', () => {
    const narrowing = {
      userId: 'me',
      sharedConversationIds: ['theirs'],
    };
    // `company` is owned, unassigned: Team only.
    expect(
      countUnreadChats([mine, theirs, company], false, narrowing, 'me')
    ).toEqual({ inbox: 1, team: 3 });
  });
});
