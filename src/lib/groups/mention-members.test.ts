import { describe, expect, it } from 'vitest';

import {
  type MentionMember,
  membersByWaId,
  mentionableMembers,
  mentionLabel,
  fetchMentionMembers,
  mentionMembersUrl,
  mentionTargetKey,
  parseMentionMembers,
  toMentionMembers,
  workGroupMentionMembers,
} from './mention-members';

const m = (waId: string, name: string | null = null): MentionMember => ({
  waId,
  name,
  kind: name ? 'contact' : null,
});

describe('mentionLabel', () => {
  it('uses the name, else the number with a plus', () => {
    expect(mentionLabel(m('971501234567', 'Sara'))).toBe('Sara');
    expect(mentionLabel(m('971501234567'))).toBe('+971501234567');
    expect(mentionLabel(m('971501234567', '  '))).toBe('+971501234567');
  });
});

describe('membersByWaId', () => {
  it('indexes by number', () => {
    const map = membersByWaId([m('971501234567', 'Sara'), m('447700900123')]);
    expect(map.get('971501234567')?.name).toBe('Sara');
    expect(map.size).toBe(2);
  });
});

describe('mentionableMembers', () => {
  it('drops hidden @lid members, our own number and repeats', () => {
    const list = [
      m('971501234567', 'Sara'),
      m('123456789012345@lid'),
      m('971500000001'),
      m('971501234567', 'Again'),
      m('447700900123'),
    ];
    expect(
      mentionableMembers(list, ['+971 50 000 0001']).map((x) => x.waId)
    ).toEqual(['971501234567', '447700900123']);
  });
});

it('keys a target by kind and id', () => {
  expect(mentionTargetKey({ kind: 'submission', groupId: 'g1' })).toBe(
    'submission:g1'
  );
});

describe('toMentionMembers', () => {
  it('names staff first, then contacts, and drops hidden and own numbers', () => {
    const out = toMentionMembers(
      [
        '971500000001',
        '971500000002',
        '971500000003',
        '123@lid',
        '971500000009',
      ],
      {
        staff: new Map([['971500000001', 'Ali']]),
        contacts: new Map([
          ['971500000001', 'Customer Ali'],
          ['971500000002', 'Sara'],
        ]),
      },
      ['+971 50 000 0009']
    );
    expect(out).toEqual([
      { waId: '971500000001', name: 'Ali', kind: 'staff' },
      { waId: '971500000002', name: 'Sara', kind: 'contact' },
      { waId: '971500000003', name: null, kind: null },
    ]);
  });
});

describe('workGroupMentionMembers', () => {
  it('reads participants and drops our own number', () => {
    const out = workGroupMentionMembers({
      own_wa_id: '971500000009',
      participants: [
        { wa_id: '971500000002', contact_name: 'Sara' },
        { wa_id: '971500000009', contact_name: null },
        { wa_id: '55@lid', contact_name: null },
        { wa_id: 7 },
        null,
      ],
    });
    expect(out).toEqual([
      { waId: '971500000002', name: 'Sara', kind: 'contact' },
    ]);
  });
  it('answers [] for junk', () => {
    expect(workGroupMentionMembers(null)).toEqual([]);
    expect(workGroupMentionMembers({ participants: 'x' })).toEqual([]);
  });
});

describe('parseMentionMembers', () => {
  it('keeps well-formed members only', () => {
    expect(
      parseMentionMembers({
        members: [
          { waId: '971500000001', name: 'Ali', kind: 'staff' },
          { waId: '971500000002', name: 5, kind: 'boss' },
          { waId: 'abc' },
          'x',
        ],
      })
    ).toEqual([
      { waId: '971500000001', name: 'Ali', kind: 'staff' },
      { waId: '971500000002', name: null, kind: null },
    ]);
    expect(parseMentionMembers({})).toEqual([]);
  });
});

describe('fetchMentionMembers', () => {
  const ok = (body: unknown) =>
    (async () =>
      new Response(JSON.stringify(body), { status: 200 })) as typeof fetch;

  it('reads each kind from its own route', () => {
    expect(mentionMembersUrl({ kind: 'group', groupId: 'g1' })).toBe(
      '/api/whatsapp/groups/g1'
    );
    expect(mentionMembersUrl({ kind: 'submission', groupId: 's1' })).toBe(
      '/api/submission-groups/s1/participants'
    );
  });

  it('parses a work group answer', async () => {
    const out = await fetchMentionMembers(
      { kind: 'group', groupId: 'g1' },
      ok({
        own_wa_id: '971500000009',
        participants: [
          { wa_id: '971500000002', contact_name: 'Sara' },
          { wa_id: '971500000009' },
        ],
      })
    );
    expect(out).toEqual([
      { waId: '971500000002', name: 'Sara', kind: 'contact' },
    ]);
  });

  it('parses a submission group answer', async () => {
    const out = await fetchMentionMembers(
      { kind: 'submission', groupId: 's1' },
      ok({ members: [{ waId: '971500000001', name: 'Ali', kind: 'staff' }] })
    );
    expect(out).toEqual([{ waId: '971500000001', name: 'Ali', kind: 'staff' }]);
  });

  it('answers null on an error status or a network failure', async () => {
    const bad = (async () =>
      new Response('{}', { status: 503 })) as typeof fetch;
    const down = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    const t = { kind: 'submission' as const, groupId: 's1' };
    expect(await fetchMentionMembers(t, bad)).toBeNull();
    expect(await fetchMentionMembers(t, down)).toBeNull();
  });
});
