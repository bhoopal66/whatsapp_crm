import { describe, expect, it } from 'vitest';

import {
  countInboxUnread,
  formatCount,
  inboxHrefFor,
  overdueCases,
  tileState,
} from './attention';

const row = (over: Record<string, unknown> = {}) => ({
  unread_count: 2,
  campaign_broadcast_id: null,
  human_engaged_at: null,
  assigned_agent_id: undefined,
  ai_autoreply_disabled: false,
  ai_reply_count: 0,
  chat_tag_id: null,
  ...over,
});

describe('countInboxUnread', () => {
  const botChat = row({ campaign_broadcast_id: 'b1', ai_reply_count: 1 });

  it('leaves out a campaign chat the live bot is answering', () => {
    expect(countInboxUnread([row(), botChat], true, 'me')).toBe(1);
  });

  it('counts that chat when the bot is not live', () => {
    expect(countInboxUnread([row(), botChat], false, 'me')).toBe(2);
  });

  it('ignores rows with nothing unread', () => {
    expect(
      countInboxUnread([row({ unread_count: 0 }), row()], true, 'me')
    ).toBe(1);
  });
});

describe('countInboxUnread, personal and department chats', () => {
  it("leaves out other people's personal chats, keeps mine", () => {
    const rows = [
      row({ personal_owner_id: 'other' }),
      row({ personal_owner_id: 'me' }),
      row(),
    ];
    expect(countInboxUnread(rows, false, 'me')).toBe(2);
  });

  it("leaves out a department chat that isn't mine", () => {
    const rows = [
      row({ inbox_department: 'hr', user_id: 'x', assigned_agent_id: 'y' }),
      row({ inbox_department: 'hr', user_id: 'me' }),
      row({ inbox_department: 'hr', assigned_agent_id: 'me' }),
    ];
    expect(countInboxUnread(rows, false, 'me')).toBe(2);
  });

  it("counts other people's personal chats in the wide (Team inbox) view", () => {
    const rows = [row({ personal_owner_id: 'other' }), row()];
    expect(countInboxUnread(rows, false, 'me', true)).toBe(2);
    expect(countInboxUnread(rows, false, 'me', false)).toBe(1);
  });

  it("still leaves out a department chat that isn't mine in the wide view", () => {
    const rows = [
      row({ inbox_department: 'hr', user_id: 'x', assigned_agent_id: 'y' }),
    ];
    expect(countInboxUnread(rows, false, 'me', true)).toBe(0);
  });

  it("counts a colleague's chat of my own department (an HR leader)", () => {
    const rows = [
      row({ inbox_department: 'hr', user_id: 'x', assigned_agent_id: 'y' }),
      row({ inbox_department: 'it', user_id: 'x', assigned_agent_id: 'y' }),
    ];
    expect(countInboxUnread(rows, false, 'me', true, 'hr')).toBe(1);
  });

  it('fails closed without a viewer', () => {
    const rows = [
      row({ personal_owner_id: 'other' }),
      row({ inbox_department: 'hr', user_id: 'me' }),
      row(),
    ];
    expect(countInboxUnread(rows, false, null)).toBe(1);
  });
});

describe('overdueCases', () => {
  it('counts overdue rows and those with the customer waiting', () => {
    expect(
      overdueCases([
        { slaState: 'overdue', customerWaiting: true },
        { slaState: 'overdue', customerWaiting: false },
        { slaState: 'due_soon', customerWaiting: true },
        { slaState: null, customerWaiting: false },
      ])
    ).toEqual({ overdue: 2, waiting: 1 });
  });
});

describe('tileState', () => {
  it('loads until a count exists, and errors only without one', () => {
    expect(tileState(null, false)).toBe('loading');
    expect(tileState(null, true)).toBe('error');
    expect(tileState(3, true)).toBe('alert');
  });

  it('reads zero as clear and more as alert', () => {
    expect(tileState(0, false)).toBe('clear');
    expect(tileState(1, false)).toBe('alert');
  });
});

describe('tileState with a second set', () => {
  it('stays an alert while the second set is non-empty', () => {
    expect(tileState(0, false, 2)).toBe('alert');
    expect(tileState(0, false, 0)).toBe('clear');
    expect(tileState(null, false, 2)).toBe('loading');
  });
});

describe('inboxHrefFor', () => {
  it('sends a team leader, admin or owner to the team inbox and everyone else to theirs', () => {
    for (const r of ['owner', 'admin', 'team_leader'])
      expect(inboxHrefFor(r)).toBe('/team-inbox');
    for (const r of ['agent', 'viewer', 'bank_guest', 'nope', null, undefined])
      expect(inboxHrefFor(r)).toBe('/inbox');
  });
});

describe('formatCount', () => {
  it('marks a cut-short list with +', () => {
    expect(formatCount(12)).toBe('12');
    expect(formatCount(12, true)).toBe('12+');
  });
});
