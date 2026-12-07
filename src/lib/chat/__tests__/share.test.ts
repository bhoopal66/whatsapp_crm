import { describe, expect, it } from 'vitest';

import {
  canShareCall,
  canShareToTeamChat,
  sharedCallCardView,
  sharedCardName,
  sharedCardView,
  shareTargets,
} from '../share';
import {
  toSharedCallCard,
  toSharedCard,
  type ChannelWithMembership,
} from '../types';

const ch = (
  id: string,
  kind: ChannelWithMembership['kind'],
  name: string | null,
  o: { member?: boolean; archived?: boolean } = {}
): ChannelWithMembership => ({
  id,
  accountId: 'ws',
  kind,
  name,
  topic: null,
  dmMemberIds: [],
  createdBy: 'u',
  archivedAt: o.archived ? '2026-10-01T00:00:00Z' : null,
  createdAt: '2026-01-01T00:00:00Z',
  posting: 'everyone',
  threadReplies: 'everyone',
  mentionEveryone: 'everyone',
  audienceMinRole: null,
  audienceTeamRestricted: false,
  membership: o.member
    ? {
        channelId: id,
        userId: 'me',
        role: 'member',
        joinedAt: '2026-01-01T00:00:00Z',
        lastReadAt: null,
        muted: false,
      }
    : null,
});

const channels = [
  ch('t1', 'team', 'sales', { member: true }),
  ch('t2', 'team', 'mashreq-desk'),
  ch('t3', 'team', 'old', { archived: true, member: true }),
  ch('p1', 'private', 'leads-٢٠٢٦', { member: true }),
  ch('p2', 'private', 'hr'),
  ch('d1', 'dm', null, { member: true }),
  ch('r1', 'deal_room', 'deal ADCB', { member: true }),
];

describe('shareTargets', () => {
  it('offers open team channels and the private ones you are in, joined first', () => {
    expect(shareTargets(channels).map((c) => [c.id, c.joined])).toEqual([
      ['p1', true],
      ['t1', true],
      ['t2', false],
    ]);
  });

  it('filters by name, ignoring case, a leading # and Arabic-Indic digits', () => {
    expect(shareTargets(channels, '#MASH').map((c) => c.id)).toEqual(['t2']);
    expect(shareTargets(channels, '2026').map((c) => c.id)).toEqual(['p1']);
    // 'hr' is a private channel you are not in; mashreq-desk merely contains it.
    expect(shareTargets(channels, 'hr').map((c) => c.id)).toEqual(['t2']);
  });

  it('adds the Team notes of deal rooms you are in for a call card, never DMs', () => {
    const rooms = [
      ...channels,
      ch('r2', 'deal_room', 'deal FAB'),
      ch('r3', 'deal_room', 'deal old', { member: true, archived: true }),
    ];
    expect(
      shareTargets(rooms, '', { dealRooms: true }).map((c) => [c.id, c.kind])
    ).toEqual([
      ['r1', 'deal_room'],
      ['p1', 'private'],
      ['t1', 'team'],
      ['t2', 'team'],
    ]);
    expect(shareTargets(rooms).some((c) => c.kind === 'deal_room')).toBe(false);
  });

  it("leaves out channels a bank guest reads, but not a deal room's Team notes", () => {
    const withGuests = new Set(['t2', 'p1', 'r1']);
    expect(shareTargets(channels, '', { withGuests }).map((c) => c.id)).toEqual(
      ['t1']
    );
    expect(
      shareTargets(channels, '', { dealRooms: true, withGuests }).map(
        (c) => c.id
      )
    ).toEqual(['r1', 't1']);
  });
});

describe('canShareCall', () => {
  it('follows the conversation share, and never offers an erased call', () => {
    expect(canShareCall('agent', 'fetched')).toBe(true);
    expect(canShareCall('team_leader', 'none')).toBe(true);
    expect(canShareCall('agent', 'erased')).toBe(false);
    expect(canShareCall('viewer', 'none')).toBe(false);
    expect(canShareCall('bank_guest', 'none')).toBe(false);
    expect(canShareCall(null, 'none')).toBe(false);
  });
});

describe('sharedCallCardView', () => {
  const row = {
    message_id: 'm1',
    can_open: true,
    erased: false,
    call_id: 'c1',
    direction: 'inbound',
    status: 'answered',
    started_at: '2026-10-02T09:00:00Z',
    talk_seconds: 192,
    outcome: 'interested',
    notes: 'wants the card',
    agent_name: 'Rana',
    contact_id: 'k1',
    contact_name: '  ',
    phone: '+971 XXXXXXX01',
  };

  it('shows the call to someone who may see it, the masked number for a blank name', () => {
    expect(sharedCallCardView(toSharedCallCard(row))).toEqual({
      access: true,
      erased: false,
      direction: 'inbound',
      startedAt: '2026-10-02T09:00:00Z',
      talkSeconds: 192,
      outcome: 'interested',
      notes: 'wants the card',
      agentName: 'Rana',
      contactId: 'k1',
      who: '+971 XXXXXXX01',
    });
  });

  it('shows nothing without access, whatever the row carried', () => {
    expect(
      sharedCallCardView(toSharedCallCard({ ...row, can_open: false }))
    ).toEqual({
      access: false,
    });
  });

  it('shows only that an erased call was erased', () => {
    expect(
      sharedCallCardView(toSharedCallCard({ ...row, erased: true }))
    ).toEqual({
      access: true,
      erased: true,
    });
  });
});

describe('canShareToTeamChat', () => {
  it.each([
    ['owner', true],
    ['admin', true],
    ['team_leader', true],
    ['agent', true],
    ['viewer', false],
    ['bank_guest', false],
    [null, false],
  ] as const)('%s → %s', (role, ok) => {
    expect(canShareToTeamChat(role)).toBe(ok);
  });
});

describe('sharedCardView', () => {
  const snapshot = {
    contact_name: 'Ms Customer',
    phone: '+971 XXXXXXX12',
    company: 'Acme LLC',
    owner: 'Rana',
    last_messages: [
      { sender_type: 'agent', content_text: 'hello', created_at: 't1' },
      {
        sender_type: 'customer',
        content_text: 'my salary is',
        created_at: 't2',
      },
      { sender_type: 'agent', content_text: 'noted', created_at: 't3' },
    ],
  };

  it('maps a no-access row (087 sends no id or snapshot) to no access', () => {
    const card = toSharedCard({
      message_id: 'm1',
      conversation_id: null,
      snapshot: null,
      can_open: false,
      chat_tag: null,
      status: null,
      last_message_at: null,
    });
    expect(card.conversationId).toBeNull();
    expect(card.snapshot.contactName).toBeNull();
    expect(card.snapshot.lastMessages).toEqual([]);
    expect(sharedCardView(card)).toEqual({ access: false });
  });

  it('never shows a snapshot without access, whatever the row carried', () => {
    const card = toSharedCard({
      message_id: 'm1',
      conversation_id: 'cv1',
      snapshot,
      can_open: false,
    });
    const view = sharedCardView(card);
    expect(view).toEqual({ access: false });
    expect(JSON.stringify(view)).not.toContain('Customer');
  });

  it('shows the snapshot and live tag to a viewer', () => {
    const card = toSharedCard({
      message_id: 'm1',
      conversation_id: 'cv1',
      snapshot,
      can_open: true,
      chat_tag: { name: 'Interested', color: '#22c55e' },
      status: 'open',
    });
    expect(sharedCardView(card)).toEqual({
      access: true,
      erased: false,
      conversationId: 'cv1',
      name: 'Ms Customer',
      owner: 'Rana',
      details: '+971 XXXXXXX12 · Acme LLC',
      lastMessages: [
        {
          senderType: 'customer',
          contentText: 'my salary is',
          createdAt: 't2',
        },
        { senderType: 'agent', contentText: 'noted', createdAt: 't3' },
      ],
      tag: { name: 'Interested', color: '#22c55e' },
    });
  });

  // 405: an erased customer's card holds only `erased` and `taken_at`.
  it('shows only that the customer was erased, whatever the row carried', () => {
    const card = toSharedCard({
      message_id: 'm1',
      conversation_id: 'cv1',
      snapshot: { ...snapshot, erased: true },
      can_open: true,
      chat_tag: { name: 'Interested', color: '#22c55e' },
    });
    expect(card.snapshot.erased).toBe(true);
    const view = sharedCardView(card);
    expect(view).toEqual({ access: true, erased: true });
    expect(JSON.stringify(view)).not.toContain('Customer');
  });

  it('keeps an erased card without access at no access', () => {
    const card = toSharedCard({
      message_id: 'm1',
      conversation_id: null,
      snapshot: null,
      can_open: false,
    });
    expect(
      sharedCardView({
        ...card,
        snapshot: { ...card.snapshot, erased: true },
      })
    ).toEqual({ access: false });
  });

  it('reads erased only when the snapshot says exactly true', () => {
    for (const erased of ['true', 1, null, undefined])
      expect(
        toSharedCard({
          message_id: 'm1',
          conversation_id: 'cv1',
          snapshot: { ...snapshot, erased },
          can_open: true,
        }).snapshot.erased
      ).toBe(false);
  });

  // The thread panel's subtitle reads the name through the view too.
  it('names the customer beside the card only for a viewer of a live card', () => {
    const row = { message_id: 'm1', conversation_id: 'cv1', snapshot };
    expect(sharedCardName(toSharedCard({ ...row, can_open: true }))).toBe(
      'Ms Customer'
    );
    expect(sharedCardName(toSharedCard({ ...row, can_open: false }))).toBe(
      null
    );
    expect(
      sharedCardName(
        toSharedCard({
          ...row,
          snapshot: { ...snapshot, erased: true },
          can_open: true,
        })
      )
    ).toBe(null);
    expect(sharedCardName(null)).toBe(null);
  });
});
