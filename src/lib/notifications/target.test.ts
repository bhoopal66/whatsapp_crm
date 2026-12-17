import { describe, expect, it } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';

import {
  notificationRow,
  notificationTarget,
  type BellContext,
} from './target';

const CONV = '11111111-1111-4111-8111-111111111111';
const CONTACT = '22222222-2222-4222-8222-222222222222';
const ROOM = '33333333-3333-4333-8333-333333333333';
const CH = '44444444-4444-4444-8444-444444444444';
const ROW = '55555555-5555-4555-8555-555555555555';

describe('notificationTarget', () => {
  it.each([
    'conversation_assigned',
    'ai_handoff',
    'ai_owner_draft',
    'conversation_shared',
    'insight_attention',
    'response_target_missed',
    'response_escalated',
    'response_unassigned',
  ])('%s opens the chat', (type) => {
    expect(
      notificationTarget(
        { type, conversation_id: CONV, contact_id: CONTACT, meta: {} },
        'agent'
      )
    ).toBe(`/inbox?c=${CONV}`);
    expect(
      notificationTarget({ type, conversation_id: 'nope' }, 'agent')
    ).toBeNull();
  });

  it('task_assigned opens the customer page, else the chat, else /calls', () => {
    const type = 'task_assigned';
    {
      expect(
        notificationTarget(
          { type, contact_id: CONTACT, conversation_id: CONV },
          'agent'
        )
      ).toBe(`/contacts/${CONTACT}`);
      expect(
        notificationTarget(
          { type, contact_id: null, conversation_id: CONV },
          'agent'
        )
      ).toBe(`/inbox?c=${CONV}`);
      expect(
        notificationTarget(
          { type, contact_id: 'x', conversation_id: null },
          'agent'
        )
      ).toBe('/calls');
    }
  });

  it('task_due opens the customer page, else the calendar', () => {
    expect(
      notificationTarget(
        { type: 'task_due', contact_id: CONTACT, conversation_id: CONV },
        'agent'
      )
    ).toBe(`/contacts/${CONTACT}`);
    expect(
      notificationTarget(
        { type: 'task_due', contact_id: null, conversation_id: CONV },
        'agent'
      )
    ).toBe('/calendar');
    expect(
      notificationTarget({ type: 'task_due', contact_id: 'x' }, 'agent')
    ).toBe('/calendar');
  });

  it.each([
    'calendar_invite',
    'calendar_update',
    'calendar_cancelled',
    'calendar_response',
    'event_reminder',
  ])('%s opens the calendar on the event', (type) => {
    expect(
      notificationTarget({ type, meta: { event_id: ROOM } }, 'agent')
    ).toBe(`/calendar?event=${ROOM}`);
    for (const meta of [null, 'x', [], { event_id: 'nope' }, {}]) {
      expect(notificationTarget({ type, meta }, 'agent')).toBeNull();
    }
    expect(
      notificationTarget({ type, meta: { event_id: ROOM } }, 'bank_guest')
    ).toBeNull();
  });

  it('meeting_reminder opens the meeting', () => {
    expect(
      notificationTarget(
        { type: 'meeting_reminder', meta: { meeting_id: ROOM } },
        'agent'
      )
    ).toBe(`/meetings/${ROOM}`);
    expect(
      notificationTarget(
        { type: 'meeting_reminder', meta: { meeting_id: 'nope' } },
        'agent'
      )
    ).toBeNull();
  });

  it.each(['call_missed', 'callback_requested', 'call_outcome_due'])(
    '%s opens the customer page, else the missed-calls view',
    (type) => {
      expect(
        notificationTarget(
          {
            type,
            contact_id: CONTACT,
            conversation_id: CONV,
            meta: { call_id: ROW, contact_id: CONTACT, task_id: ROW },
          },
          'agent'
        )
      ).toBe(`/contacts/${CONTACT}`);
      expect(
        notificationTarget(
          { type, meta: { call_id: ROW, contact_id: CONTACT } },
          'agent'
        )
      ).toBe(`/contacts/${CONTACT}`);
      expect(
        notificationTarget(
          { type, contact_id: null, meta: { call_id: ROW, contact_id: null } },
          'agent'
        )
      ).toBe('/calls');
      expect(notificationTarget({ type, meta: 'junk' }, 'agent')).toBe(
        '/calls'
      );
    }
  );

  it.each(['deal_room_join_request', 'deal_room_update', 'deal_room_message'])(
    '%s opens the deal room',
    (type) => {
      expect(
        notificationTarget(
          { type, meta: { room_id: ROOM, channel_id: CH, event: 'x' } },
          'agent'
        )
      ).toBe(`/chat/rooms/${ROOM}`);
      for (const meta of [
        null,
        'x',
        [],
        { room_id: 'nope' },
        { channel_id: CH },
      ])
        expect(notificationTarget({ type, meta }, 'agent')).toBeNull();
    }
  );

  it.each(['channel_disconnected', 'channel_reconnected'])(
    '%s of a personal number opens the profile tab, for any role',
    (type) => {
      const row = { type, meta: { personal: true } };
      for (const role of ['owner', 'admin', 'team_leader', 'agent', 'viewer']) {
        expect(notificationTarget(row, role as AccountRole)).toBe(
          '/settings?tab=profile'
        );
      }
      expect(
        notificationTarget({ type, meta: { personal: false } }, 'agent')
      ).toBeNull();
    }
  );

  it.each(['channel_disconnected', 'channel_reconnected'])(
    '%s of the automatic messages number opens Staff alerts (443)',
    (type) => {
      const row = { type, meta: { automation: true } };
      expect(notificationTarget(row, 'admin')).toBe(
        '/settings?tab=staff-alerts'
      );
      expect(notificationTarget(row, 'agent')).toBeNull();
    }
  );

  it('whatsapp_reconnect_reminder opens the profile tab, for any role (391)', () => {
    const row = {
      type: 'whatsapp_reconnect_reminder',
      meta: { personal: true },
    };
    for (const role of ['owner', 'admin', 'team_leader', 'agent', 'viewer']) {
      expect(notificationTarget(row, role as AccountRole)).toBe(
        '/settings?tab=profile'
      );
    }
  });

  it.each([
    'channel_disconnected',
    'channel_reconnected',
    'inbound_message_failed',
    'meta_number_alert',
  ])('%s opens WhatsApp settings for those who can edit settings', (type) => {
    expect(notificationTarget({ type }, 'owner')).toBe(
      '/settings?tab=whatsapp'
    );
    expect(notificationTarget({ type }, 'admin')).toBe(
      '/settings?tab=whatsapp'
    );
    expect(notificationTarget({ type }, 'team_leader')).toBeNull();
    expect(notificationTarget({ type }, 'agent')).toBeNull();
    expect(notificationTarget({ type }, null)).toBeNull();
  });

  it('work_handed_over opens the inbox', () => {
    expect(
      notificationTarget(
        { type: 'work_handed_over', meta: { from: ROW, chats: 3 } },
        'agent'
      )
    ).toBe('/inbox');
  });

  it.each(['pbx_connection_silent', 'pbx_connection_restored'])(
    '%s opens Phone system settings for those who can edit settings',
    (type) => {
      const meta = { connection_id: CH };
      expect(notificationTarget({ type, meta }, 'owner')).toBe(
        '/settings?tab=phone-system'
      );
      expect(notificationTarget({ type, meta }, 'admin')).toBe(
        '/settings?tab=phone-system'
      );
      expect(notificationTarget({ type, meta }, 'team_leader')).toBeNull();
      expect(notificationTarget({ type, meta }, 'bank_guest')).toBeNull();
      expect(notificationTarget({ type, meta }, null)).toBeNull();
    }
  );

  it('team_activity_alert opens Team activity for leaders and up', () => {
    const type = 'team_activity_alert';
    expect(notificationTarget({ type }, 'admin')).toBe('/team-activity');
    expect(notificationTarget({ type }, 'team_leader')).toBe('/team-activity');
    expect(notificationTarget({ type }, 'agent')).toBeNull();
    expect(notificationTarget({ type }, undefined)).toBeNull();
  });

  it('an unlock request opens the Unlock requests tab for leaders and up', () => {
    const type = 'team_activity_unlock_request';
    expect(notificationTarget({ type }, 'admin')).toBe(
      '/team-activity?tab=unlocks'
    );
    expect(notificationTarget({ type }, 'team_leader')).toBe(
      '/team-activity?tab=unlocks'
    );
    expect(notificationTarget({ type }, 'agent')).toBeNull();
  });

  it('an unlock decision opens My activity', () => {
    const type = 'team_activity_unlock_decided';
    expect(notificationTarget({ type }, 'agent')).toBe('/my-activity');
  });

  it.each(['chat_mention', 'chat_dm', 'chat_thread_reply', 'chat_broadcast'])(
    '%s opens team chat',
    (type) => {
      expect(
        notificationTarget(
          {
            type,
            meta: { channel_id: CH, message_id: ROW, thread_root_id: null },
          },
          'agent'
        )
      ).toBe(`/chat/${CH}`);
      expect(
        notificationTarget({ type, meta: { channel_id: 'x' } }, 'agent')
      ).toBeNull();
    }
  );

  it.each(['meeting_invite', 'meeting_update', 'meeting_cancelled'])(
    '%s opens the meeting',
    (type) => {
      expect(
        notificationTarget({ type, meta: { meeting_id: ROOM } }, 'agent')
      ).toBe(`/meetings/${ROOM}`);
      for (const meta of [null, 'x', [], { meeting_id: 'nope' }, {}]) {
        expect(notificationTarget({ type, meta }, 'agent')).toBeNull();
      }
      expect(
        notificationTarget({ type, meta: { meeting_id: ROOM } }, 'bank_guest')
      ).toBeNull();
    }
  );

  it('group_join_request opens the group requests tab', () => {
    expect(
      notificationTarget(
        { type: 'group_join_request', meta: { group_id: ROOM } },
        'agent'
      )
    ).toBe(`/groups/${ROOM}?tab=requests`);
    expect(
      notificationTarget(
        { type: 'group_join_request', meta: { group_id: 'nope' } },
        'agent'
      )
    ).toBeNull();
  });

  it('submission_group_message opens the submission group', () => {
    expect(
      notificationTarget(
        { type: 'submission_group_message', meta: { group_id: ROOM } },
        'agent'
      )
    ).toBe(`/submission-groups/${ROOM}`);
    expect(
      notificationTarget(
        { type: 'submission_group_message', meta: { group_id: 'nope' } },
        'agent'
      )
    ).toBeNull();
    expect(
      notificationTarget({ type: 'submission_group_message' }, 'agent')
    ).toBeNull();
  });

  it('change_check_failed opens the case (427), never for a bank guest', () => {
    const meta = { case_id: ROOM, finding_id: ROW, check_key: 'x' };
    for (const role of ['owner', 'admin', 'team_leader', 'agent']) {
      expect(
        notificationTarget(
          { type: 'change_check_failed', meta },
          role as AccountRole
        )
      ).toBe(`/cases/${ROOM}`);
    }
    expect(
      notificationTarget(
        { type: 'change_check_failed', meta: { case_id: 'nope' } },
        'agent'
      )
    ).toBeNull();
    expect(
      notificationTarget({ type: 'change_check_failed' }, 'agent')
    ).toBeNull();
    expect(
      notificationTarget({ type: 'change_check_failed', meta }, 'bank_guest')
    ).toBeNull();
  });

  it('case_not_funded opens the case, or the list when it is about several (451)', () => {
    const type = 'case_not_funded';
    expect(
      notificationTarget({ type, meta: { case_id: ROOM, cases: 1 } }, 'agent')
    ).toBe(`/cases/${ROOM}`);
    expect(notificationTarget({ type, meta: { cases: 3 } }, 'agent')).toBe(
      '/cases?stage=Approved'
    );
    expect(
      notificationTarget({ type, meta: { cases: 3 } }, 'bank_guest')
    ).toBeNull();
  });

  it('a bell of an ended group the reader lost opens the customer (308)', () => {
    const meta = { group_id: ROOM, ended: true };
    expect(
      notificationTarget(
        { type: 'submission_group_message', contact_id: CH, meta },
        'agent'
      )
    ).toBe(`/contacts/${CH}`);
    // The contact was deleted since: nothing, never the group.
    expect(
      notificationTarget(
        { type: 'submission_group_message', contact_id: null, meta },
        'agent'
      )
    ).toBeNull();
  });

  it('a bank guest is only sent to team chat', () => {
    expect(
      notificationTarget(
        { type: 'chat_dm', meta: { channel_id: CH } },
        'bank_guest'
      )
    ).toBe(`/chat/${CH}`);
    expect(
      notificationTarget(
        { type: 'deal_room_update', meta: { room_id: ROOM } },
        'bank_guest'
      )
    ).toBe(`/chat/rooms/${ROOM}`);
    expect(
      notificationTarget(
        { type: 'conversation_assigned', conversation_id: CONV },
        'bank_guest'
      )
    ).toBeNull();
    expect(
      notificationTarget(
        { type: 'call_missed', contact_id: CONTACT },
        'bank_guest'
      )
    ).toBeNull();
  });

  it('an unknown type opens nothing, whatever it carries', () => {
    expect(
      notificationTarget(
        { type: 'something_new', conversation_id: CONV, contact_id: CONTACT },
        'owner'
      )
    ).toBeNull();
    expect(notificationTarget({ type: undefined }, 'owner')).toBeNull();
  });
});

describe('notificationRow', () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const G = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const UNLISTED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  // An agent in A (active), an admin in B, a bank guest in G.
  const ctx: BellContext = {
    activeWorkspaceId: A,
    activeRole: 'agent',
    workspaces: [
      { accountId: A, name: 'Taamul Credit', shortName: 'TC', role: 'agent' },
      { accountId: B, name: 'TrafeeqPay', shortName: 'TP', role: 'admin' },
      { accountId: G, name: '', shortName: 'BK', role: 'bank_guest' },
    ],
  };
  const alert = { type: 'channel_disconnected' };

  it('opens an active-workspace row in place, with the active role', () => {
    expect(notificationRow({ ...alert, account_id: A }, ctx)).toEqual({
      href: null,
      otherWorkspace: null,
    });
    expect(
      notificationRow(
        { type: 'conversation_assigned', account_id: A, conversation_id: CONV },
        ctx
      )
    ).toEqual({ href: `/inbox?c=${CONV}`, otherWorkspace: null });
  });

  it("plans another workspace's row with the role held there", () => {
    expect(notificationRow({ ...alert, account_id: B }, ctx)).toEqual({
      href: '/settings?tab=whatsapp',
      otherWorkspace: { accountId: B, name: 'TrafeeqPay' },
    });
    // Admin here, agent there: the settings screen is not theirs there.
    const admin: BellContext = {
      ...ctx,
      activeRole: 'admin',
      workspaces: [
        { accountId: A, name: 'Taamul Credit', shortName: 'TC', role: 'admin' },
        { accountId: B, name: 'TrafeeqPay', shortName: 'TP', role: 'agent' },
      ],
    };
    expect(notificationRow({ ...alert, account_id: A }, admin).href).toBe(
      '/settings?tab=whatsapp'
    );
    expect(notificationRow({ ...alert, account_id: B }, admin)).toEqual({
      href: null,
      otherWorkspace: { accountId: B, name: 'TrafeeqPay' },
    });
  });

  it('sends a bank guest only to team chat in their workspace', () => {
    expect(
      notificationRow(
        {
          type: 'chat_mention',
          account_id: G,
          meta: { channel_id: CH, message_id: ROW },
        },
        ctx
      )
    ).toEqual({
      href: `/chat/${CH}`,
      otherWorkspace: { accountId: G, name: 'BK' },
    });
    expect(
      notificationRow(
        { type: 'conversation_assigned', account_id: G, conversation_id: CONV },
        ctx
      )
    ).toEqual({
      href: null,
      otherWorkspace: { accountId: G, name: 'BK' },
    });
  });

  it('labels an unlisted workspace without a name and no role', () => {
    expect(notificationRow({ ...alert, account_id: UNLISTED }, ctx)).toEqual({
      href: null,
      otherWorkspace: { accountId: UNLISTED, name: null },
    });
    expect(
      notificationRow(
        {
          type: 'conversation_assigned',
          account_id: UNLISTED,
          conversation_id: CONV,
        },
        ctx
      ).href
    ).toBe(`/inbox?c=${CONV}`);
  });

  it('opens in place while either workspace id is unknown', () => {
    const loading: BellContext = { ...ctx, activeWorkspaceId: null };
    expect(notificationRow({ ...alert, account_id: B }, loading)).toEqual({
      href: null,
      otherWorkspace: null,
    });
    expect(notificationRow({ ...alert, account_id: null }, ctx)).toEqual({
      href: null,
      otherWorkspace: null,
    });
  });

  it('webhook_disabled opens API for owners and admins (293)', () => {
    const n = { type: 'webhook_disabled' } as never;
    expect(notificationTarget(n, 'admin')).toBe('/settings?tab=api');
    expect(notificationTarget(n, 'agent')).toBeNull();
  });

  it('retention_failed opens Privacy for owners and admins (282)', () => {
    const n = { type: 'retention_failed' } as never;
    expect(notificationTarget(n, 'owner')).toBe('/settings?tab=privacy');
    expect(notificationTarget(n, 'agent')).toBeNull();
  });
});
