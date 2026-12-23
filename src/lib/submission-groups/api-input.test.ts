import { describe, expect, it, vi } from 'vitest';
import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import { parseNumberLoads } from '@/lib/whatsapp/spread';
import {
  chooseHostingNumber,
  coordinatorPhoneList,
  defaultSubject,
  MAX_COORDINATOR_PHONES,
  parseCreateInput,
  parsePatchInput,
  resolveStaff,
  serializeGroup,
} from './api-input';
import type { SubmissionGroup } from './store';

const base = {
  submission_id: ' SUB-1 ',
  customer: { phone: '+971 50 123 4567', name: 'Jane' },
  agent_email: ' Agent@Example.com ',
};

describe('parseCreateInput', () => {
  it('normalises the case fields: bank upper-cased, product trimmed, amount a decimal string', () => {
    const value = (over: Record<string, unknown>) => {
      const r = parseCreateInput({ ...base, ...over });
      if (!r.ok) throw new Error(r.message);
      return r.value;
    };
    expect(
      value({ bank: ' mashreq ', product: ' Personal loan ', amount: 1500.5 })
    ).toMatchObject({
      bankCode: 'MASHREQ',
      product: 'Personal loan',
      amount: '1500.5',
    });
    expect(value({ amount: '007.25' }).amount).toBe('7.25');
    expect(value({ amount: 0 }).amount).toBe('0');
    expect(value({ amount: '9999999999999999.99' }).amount).toBe(
      '9999999999999999.99'
    );
    expect(value({ bank: null, product: null, amount: null })).toMatchObject({
      bankCode: null,
      product: null,
      amount: null,
    });
  });

  it.each([
    [{ bank: 'X' }, "'bank'"],
    [{ bank: 'BANK-1' }, "'bank'"],
    [{ bank: 'A'.repeat(33) }, "'bank'"],
    [{ bank: 12 }, "'bank'"],
    [{ product: '   ' }, "'product'"],
    [{ product: 'p'.repeat(201) }, "'product'"],
    [{ product: 5 }, "'product'"],
    [{ amount: -1 }, "'amount'"],
    [{ amount: '-1' }, "'amount'"],
    [{ amount: 1.005 }, "'amount'"],
    [{ amount: '1e3' }, "'amount'"],
    [{ amount: 1e16 }, "'amount'"],
    [{ amount: '10000000000000000' }, "'amount'"],
    [{ amount: Number.NaN }, "'amount'"],
    [{ amount: '' }, "'amount'"],
    [{ amount: true }, "'amount'"],
  ])('refuses a malformed case field %o', (over, field) => {
    const r = parseCreateInput({ ...base, ...over });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(field);
  });

  it('normalises the minimal body and defaults the subject', () => {
    const r = parseCreateInput(base);
    expect(r).toEqual({
      ok: true,
      value: {
        submissionId: 'SUB-1',
        customerPhone: '971501234567',
        customerName: 'Jane',
        staff: [
          { field: 'agent_email', email: 'agent@example.com', label: 'agent' },
        ],
        coordinatorPhone: null,
        subject: 'Jane x Taamul Credit',
        channelId: null,
        bankCode: null,
        product: null,
        amount: null,
      },
    });
  });

  it('keeps optional staff, coordinator phone, subject and channel', () => {
    const r = parseCreateInput({
      ...base,
      coordinator_email: 'c@example.com',
      team_lead_email: 'l@example.com',
      coordinator_phone: '+971 55 765 4321',
      subject: '  Case 1 ',
      channel_id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
    });
    if (!r.ok) throw new Error(r.message);
    expect(r.value.staff.map((s) => s.label)).toEqual([
      'agent',
      'coordinator',
      'team_lead',
    ]);
    expect(r.value.coordinatorPhone).toBe('971557654321');
    expect(r.value.subject).toBe('Case 1');
    expect(r.value.channelId).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  });

  it.each([
    [null, /JSON object/],
    [{ ...base, submission_id: '   ' }, /submission_id/],
    [{ ...base, submission_id: 'x'.repeat(129) }, /submission_id/],
    [{ ...base, customer: undefined }, /'customer' is required/],
    [{ ...base, customer: { name: 'x' } }, /customer.phone/],
    [{ ...base, customer: { phone: '0501234567' } }, /country code/],
    [
      { ...base, customer: { phone: '+971501234567', name: 'x'.repeat(201) } },
      /customer.name/,
    ],
    [{ ...base, agent_email: undefined }, /'agent_email' is required/],
    [{ ...base, coordinator_email: 'nope' }, /coordinator_email/],
    [{ ...base, subject: 'x'.repeat(101) }, /subject/],
    [{ ...base, channel_id: 'not-a-uuid' }, /channel_id/],
    [{ ...base, coordinator_phone: 12 }, /coordinator_phone/],
  ])('refuses %j', (body, message) => {
    const r = parseCreateInput(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(message);
  });

  it('names the group "<company> x Taamul Credit", phone when no name', () => {
    expect(defaultSubject('Acme LLC', '971501234567')).toBe(
      'Acme LLC x Taamul Credit'
    );
    expect(defaultSubject(null, '971501234567')).toBe(
      '971501234567 x Taamul Credit'
    );
  });

  it('cuts a long name to fit 100 characters and keeps the suffix', () => {
    const subject = defaultSubject('n'.repeat(120), 'p');
    expect(subject).toHaveLength(100);
    expect(subject.endsWith(' x Taamul Credit')).toBe(true);
  });
});

describe('parsePatchInput', () => {
  it('trims the status and bounds it to 1–64 characters', () => {
    expect(parsePatchInput({ status: ' APPROVED ' })).toEqual({
      ok: true,
      value: { status: 'APPROVED' },
    });
    expect(parsePatchInput({ status: ' ' }).ok).toBe(false);
    expect(parsePatchInput({ status: 'x'.repeat(65) }).ok).toBe(false);
    expect(parsePatchInput({}).ok).toBe(false);
  });

  it('parses an old status-only body to exactly { status }', () => {
    expect(
      parsePatchInput({ status: 'APPROVED', bank: null, stage: undefined })
    ).toEqual({ ok: true, value: { status: 'APPROVED' } });
  });

  it('parses the case-sync keys into the case_sync_from_submission patch', () => {
    expect(
      parsePatchInput({
        changed_at: '2026-10-21T10:00:00+04:00',
        stage: ' Approved ',
        outcome_reason: { code: 'kyc_aml', text: ' note ' },
        bank: ' fab ',
        product: ' Personal Loan ',
        amount: '0012.50',
        compass_url: 'https://compass.example/cases/9',
        documents: [
          { key: 'emirates_id', status: 'received', file_ref: 'f:1' },
          {
            key: 'salary_cert',
            status: 'requested',
            received_at: '2026-10-20T08:00:00Z',
          },
        ],
      })
    ).toEqual({
      ok: true,
      value: {
        status: null,
        sync: {
          changedAt: '2026-10-21T06:00:00.000Z',
          patch: {
            stage: 'Approved',
            outcome_code: 'KYC_AML',
            outcome_text: 'note',
            bank: 'FAB',
            product: 'Personal Loan',
            amount: '12.50',
            external_url: 'https://compass.example/cases/9',
            documents: [
              { key: 'emirates_id', status: 'received', file_ref: 'f:1' },
              {
                key: 'salary_cert',
                status: 'requested',
                received_at: '2026-10-20T08:00:00.000Z',
              },
            ],
          },
        },
      },
    });
  });

  it('keeps a status beside the sync keys, and a sync-only body needs no status', () => {
    expect(parsePatchInput({ status: ' x ', stage: 'Submitted' })).toEqual({
      ok: true,
      value: {
        status: 'x',
        sync: { changedAt: null, patch: { stage: 'Submitted' } },
      },
    });
    expect(parsePatchInput({ changed_at: '2026-10-21T10:00:00Z' })).toEqual({
      ok: true,
      value: {
        status: null,
        sync: { changedAt: '2026-10-21T10:00:00.000Z', patch: {} },
      },
    });
    expect(parsePatchInput({ status: ' ', stage: 'Submitted' }).ok).toBe(false);
  });

  it('a changed_at from the future counts as now', () => {
    vi.useFakeTimers();
    vi.setSystemTime('2026-11-24T10:00:00.000Z');
    const at = (changed_at: string) => {
      const r = parsePatchInput({ changed_at });
      return r.ok ? r.value.sync?.changedAt : r;
    };
    expect(at('2026-11-24T13:59:00+04:00')).toBe('2026-11-24T09:59:00.000Z');
    // A local time without its zone, four hours ahead; a wrong year.
    expect(at('2026-11-24T14:00:00')).toBe('2026-11-24T10:00:00.000Z');
    expect(at('2062-11-24T10:00:00Z')).toBe('2026-11-24T10:00:00.000Z');
    vi.useRealTimers();
  });

  it('refuses malformed sync keys with a 400 message naming the field', () => {
    const msg = (body: Record<string, unknown>) => {
      const r = parsePatchInput(body);
      return r.ok ? null : r.message;
    };
    expect(msg({ changed_at: 'yesterday' })).toMatch(/changed_at/);
    expect(msg({ changed_at: '2026-13-45T00:00:00Z' })).toMatch(/changed_at/);
    expect(msg({ stage: 'x'.repeat(65) })).toMatch(/stage/);
    expect(msg({ outcome_reason: 'KYC' })).toMatch(/outcome_reason\.code/);
    expect(
      msg({ outcome_reason: { code: 'OTHER', text: 'x'.repeat(501) } })
    ).toMatch(/outcome_reason\.text/);
    expect(msg({ bank: 'f' })).toMatch(/bank/);
    expect(msg({ product: ' ' })).toMatch(/product/);
    expect(msg({ amount: -1 })).toMatch(/amount/);
    expect(msg({ compass_url: 'http://compass.example' })).toMatch(
      /compass_url/
    );
    expect(
      msg({ compass_url: `https://c.example/${'a'.repeat(2048)}` })
    ).toMatch(/compass_url/);
    expect(msg({ documents: {} })).toMatch(/documents/);
    expect(
      msg({
        documents: Array.from({ length: 101 }, () => ({
          key: 'a',
          status: 'requested',
        })),
      })
    ).toMatch(/at most 100/);
    expect(
      msg({ documents: [{ key: 'Bad-Key', status: 'received' }] })
    ).toMatch(/documents\[0\]\.key/);
    expect(msg({ documents: [{ key: 'a', status: 'lost' }] })).toMatch(
      /documents\[0\]\.status/
    );
    expect(
      msg({ documents: [{ key: 'a', status: 'received', received_at: 'x' }] })
    ).toMatch(/received_at/);
  });
});

describe('resolveStaff', () => {
  const req = [
    {
      field: 'agent_email' as const,
      email: 'a@x.com',
      label: 'agent' as const,
    },
    {
      field: 'coordinator_email' as const,
      email: 'c@x.com',
      label: 'coordinator' as const,
    },
  ];
  const row = (email: string, user_id: string) => ({
    email,
    user_id,
    role: 'agent',
    full_name: null,
  });

  it('maps each email to its person and label', () => {
    const r = resolveStaff(req, [row('c@x.com', 'u2'), row('A@X.com', 'u1')]);
    expect(r).toEqual({
      ok: true,
      staff: [
        { userId: 'u1', email: 'a@x.com', label: 'agent', role: 'agent' },
        { userId: 'u2', email: 'c@x.com', label: 'coordinator', role: 'agent' },
      ],
      filedByCoordinator: false,
    });
  });

  it('names the field of an unknown or ineligible email', () => {
    expect(resolveStaff(req, [row('a@x.com', 'u1')])).toEqual({
      ok: false,
      code: 'unknown_user',
      field: 'coordinator_email',
    });
  });

  it('refuses one person under two labels', () => {
    expect(
      resolveStaff(
        [
          req[0],
          {
            field: 'team_lead_email' as const,
            email: 'a@x.com',
            label: 'team_lead' as const,
          },
        ],
        [row('a@x.com', 'u1')]
      )
    ).toEqual({
      ok: false,
      code: 'duplicate_user',
      fields: ['agent_email', 'team_lead_email'],
    });
  });

  it('reads one person as agent and coordinator as a coordinator filing', () => {
    expect(
      resolveStaff(
        [req[0], { ...req[1], email: 'a@x.com' }],
        [row('a@x.com', 'u1')]
      )
    ).toEqual({
      ok: true,
      staff: [
        { userId: 'u1', email: 'a@x.com', label: 'agent', role: 'agent' },
      ],
      filedByCoordinator: true,
    });
  });
});

const ch = (
  id: string,
  provider: 'whapi' | 'openwa' | 'meta',
  isPrimary = false
) => ({ id, provider, isPrimary, accountId: 'a' }) as WhatsAppChannel;

describe('chooseHostingNumber', () => {
  const channels = [
    ch('m1', 'meta', true),
    ch('w1', 'whapi', true),
    ch('w2', 'whapi'),
  ];
  const pick = (over: Partial<Parameters<typeof chooseHostingNumber>[0]>) =>
    chooseHostingNumber({
      channels,
      members: [],
      agentUserId: 'u1',
      agentRole: 'agent',
      requestedId: null,
      ...over,
    });

  it('refuses a workspace without a company phone', () => {
    const others = [
      ch('m1', 'meta', true),
      { ...ch('own', 'openwa'), isPersonal: true },
    ];
    expect(pick({ channels: others })).toEqual({
      ok: false,
      code: 'no_whapi_number',
    });
    // A phone on either gateway can make groups.
    expect(pick({ channels: [...others, ch('o1', 'openwa')] })).toMatchObject({
      channel: { id: 'o1' },
    });
  });

  it('picks the default phone when every number is shared', () => {
    expect(pick({})).toMatchObject({ ok: true, channel: { id: 'w1' } });
  });

  it("picks the agent's allocated number", () => {
    const r = pick({ members: [{ config_id: 'w2', user_id: 'u1' }] });
    expect(r).toMatchObject({ ok: true, channel: { id: 'w2' } });
  });

  it("avoids someone else's number for an unallocated agent", () => {
    const r = pick({ members: [{ config_id: 'w1', user_id: 'u9' }] });
    expect(r).toMatchObject({ ok: true, channel: { id: 'w2' } });
  });

  it('refuses when every phone belongs to other people', () => {
    const members = [
      { config_id: 'w1', user_id: 'u9' },
      { config_id: 'w2', user_id: 'u9' },
    ];
    expect(pick({ members })).toEqual({
      ok: false,
      code: 'channel_not_allowed',
    });
    expect(pick({ members, agentRole: 'admin' })).toMatchObject({
      ok: true,
      channel: { id: 'w1' },
    });
  });

  describe('with a disconnected number', () => {
    const down = (id: string, isPrimary = false) => ({
      ...ch(id, 'whapi', isPrimary),
      status: 'disconnected',
    });
    const numbers = [down('w1', true), ch('w2', 'whapi'), ch('w3', 'whapi')];

    it('a connected number wins over the default and over their own', () => {
      expect(pick({ channels: numbers })).toMatchObject({
        channel: { id: 'w2' },
      });
      const members = [{ config_id: 'w1', user_id: 'u1' }];
      expect(pick({ channels: numbers, members })).toMatchObject({
        channel: { id: 'w2' },
      });
    });

    it('their own connected number still comes first', () => {
      const members = [
        { config_id: 'w1', user_id: 'u1' },
        { config_id: 'w3', user_id: 'u1' },
      ];
      expect(pick({ channels: numbers, members })).toMatchObject({
        channel: { id: 'w3' },
      });
    });

    it('chooses as before when no connected number is theirs to use', () => {
      const members = [
        { config_id: 'w2', user_id: 'u9' },
        { config_id: 'w3', user_id: 'u9' },
      ];
      expect(pick({ channels: numbers, members })).toMatchObject({
        channel: { id: 'w1' },
      });
      expect(pick({ channels: [down('w1'), down('w2', true)] })).toMatchObject({
        channel: { id: 'w2' },
      });
    });

    it('a requested number is taken as asked', () => {
      expect(pick({ channels: numbers, requestedId: 'w1' })).toMatchObject({
        channel: { id: 'w1' },
      });
    });
  });

  it('checks a requested number: a phone, of the workspace, usable by the agent', () => {
    const members = [{ config_id: 'w2', user_id: 'u9' }];
    expect(pick({ requestedId: 'w2', members })).toEqual({
      ok: false,
      code: 'channel_not_allowed',
    });
    expect(pick({ requestedId: 'm1' })).toEqual({
      ok: false,
      code: 'channel_not_allowed',
    });
    expect(pick({ requestedId: 'zz' })).toEqual({
      ok: false,
      code: 'channel_not_allowed',
    });
    expect(pick({ requestedId: 'w2' })).toMatchObject({
      ok: true,
      channel: { id: 'w2' },
    });
    expect(
      pick({ requestedId: 'w2', members, agentRole: 'owner' })
    ).toMatchObject({
      ok: true,
      channel: { id: 'w2' },
    });
  });
});

describe('serializeGroup', () => {
  const group = {
    id: 'g1',
    submissionRef: 'SUB-1',
    status: 'ACTIVE',
    submissionStatus: null,
    channelId: 'w1',
    contactId: 'c1',
    waMode: 'group',
    waGroupId: null,
    inviteLink: null,
    createdAt: new Date('2026-10-16T10:00:00Z'),
    endedAt: null,
  } as unknown as SubmissionGroup;

  it('marks a group without a WhatsApp group pending and keeps emails when known', () => {
    const out = serializeGroup(
      group,
      [
        { userId: 'u1', label: 'agent', email: 'a@x.com' },
        { userId: 'u2', label: 'coordinator' },
      ],
      { error: 'later' }
    );
    expect(out.whatsapp).toEqual({
      mode: 'group',
      group_id: null,
      invite_link: null,
      pending: true,
      refused_participants: [],
      invite_sent: false,
      invite_sent_at: null,
      error: 'later',
    });
    expect(out.access).toEqual([
      { email: 'a@x.com', user_id: 'u1', label: 'agent' },
      { user_id: 'u2', label: 'coordinator' },
    ]);
    expect(out.created_at).toBe('2026-10-16T10:00:00.000Z');
  });

  it('a none group is never pending and says so (136)', () => {
    const none = { ...group, waMode: 'none', channelId: null };
    const out = serializeGroup(none as SubmissionGroup, []);
    expect(out.whatsapp.mode).toBe('none');
    expect(out.whatsapp.pending).toBe(false);
    expect(out.whatsapp.group_id).toBeNull();
  });

  it('is not pending once ENDED', () => {
    const ended = {
      ...group,
      status: 'ENDED',
      endedAt: new Date('2026-10-17T00:00:00Z'),
    };
    const out = serializeGroup(ended as SubmissionGroup, []);
    expect(out.whatsapp.pending).toBe(false);
    expect(out.ended_at).toBe('2026-10-17T00:00:00.000Z');
  });

  it('carries when the 1:1 invite link went out (118)', () => {
    const sent = { ...group, inviteSentAt: new Date('2026-10-16T10:01:00Z') };
    const out = serializeGroup(sent as SubmissionGroup, []);
    expect(out.whatsapp.invite_sent_at).toBe('2026-10-16T10:01:00.000Z');
  });
});

describe('coordinatorPhoneList (142)', () => {
  it('takes the request number first, then the bank numbers, as digits', () => {
    expect(
      coordinatorPhoneList(
        ['+971 55 000 0001', null, '971550000002'],
        '971550000003',
        '+971 50 123 4567'
      )
    ).toEqual(['971550000003', '971550000001', '971550000002']);
  });
  it("drops duplicates, blanks and the customer's own number", () => {
    expect(
      coordinatorPhoneList(
        ['971550000001', '971501234567', '', '971550000001'],
        '+971 55 000 0001',
        '+971 50 123 4567'
      )
    ).toEqual(['971550000001']);
    expect(coordinatorPhoneList([], null, '971501234567')).toEqual([]);
  });
  it('keeps at most MAX_COORDINATOR_PHONES', () => {
    expect(MAX_COORDINATOR_PHONES).toBe(5);
    const bank = [1, 2, 3, 4, 5, 6].map((n) => `97155000000${n}`);
    expect(coordinatorPhoneList(bank, '971550000009', '971501234567')).toEqual([
      '971550000009',
      ...bank.slice(0, 4),
    ]);
    expect(coordinatorPhoneList(bank, null, '971501234567')).toEqual(
      bank.slice(0, 5)
    );
  });
});

describe('chooseHostingNumber: the numbers take new groups in turn (466, 476)', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  const LINKED_TODAY = { linked_at: '2026-12-22T11:00:00Z' };
  const madeAt = (hour: number) => ({
    last_group_at: `2026-12-22T${String(hour).padStart(2, '0')}:00:00Z`,
  });
  const numbers = [
    ch('m1', 'meta'),
    ch('w1', 'whapi', true),
    ch('o2', 'openwa'),
    ch('o3', 'openwa'),
  ];
  const pick = (
    loads: Record<string, Record<string, unknown>> | null,
    over: Partial<Parameters<typeof chooseHostingNumber>[0]> = {}
  ) => {
    const choice = chooseHostingNumber({
      channels: numbers,
      members: [],
      agentUserId: 'u1',
      agentRole: 'agent',
      requestedId: null,
      loads: parseNumberLoads({
        on: !!loads,
        numbers: Object.entries(loads ?? {}).map(([id, n]) => ({ id, ...n })),
      }),
      now,
      ...over,
    });
    return choice.ok ? choice.channel.id : choice.code;
  };

  it('the one whose last group is longest ago, on either gateway', () => {
    const loads = { w1: madeAt(9), o2: madeAt(8), o3: madeAt(10) };
    expect(pick(loads)).toBe('o2');
    expect(pick({ ...loads, o2: madeAt(11) })).toBe('w1');
    // Not shared: the default number.
    expect(pick(null)).toBe('w1');
  });

  it('one that rests after its phone was linked, after the others', () => {
    const loads = {
      w1: madeAt(11),
      o2: { ...LINKED_TODAY },
      o3: { linked_at: '2026-12-22T10:00:00Z' },
    };
    expect(pick(loads)).toBe('w1');
    // All rest: the one that is done first.
    expect(pick({ ...loads, w1: LINKED_TODAY })).toBe('o3');
  });

  it('whoever may start chats from it, for a group belongs to its case', () => {
    const loads = { w1: madeAt(9), o2: madeAt(8), o3: madeAt(10) };
    const members = ['w1', 'o2', 'o3'].map((config_id) => ({
      config_id,
      user_id: 'u9',
    }));
    expect(pick(loads, { members })).toBe('o2');
    // Asked for by the caller, a number is still the agent's to use or not.
    expect(pick(loads, { members, requestedId: 'o2' })).toBe(
      'channel_not_allowed'
    );
    expect(pick(loads, { requestedId: 'w1' })).toBe('w1');
  });

  it('of the connected ones; one of them all the same while none is connected', () => {
    const loads = { w1: madeAt(9), o2: madeAt(8) };
    const down = (...ids: string[]) =>
      numbers.map((c) =>
        ids.includes(c.id) ? { ...c, status: 'disconnected' } : c
      );
    expect(pick(loads, { channels: down('o2') })).toBe('w1');
    expect(pick(loads, { channels: down('w1', 'o2') })).toBe('w1');
  });

  it('never one with other work, and that one only without the others', () => {
    // o3 is somebody's HR line: not in the list, never in turn.
    expect(pick({ w1: madeAt(9), o2: madeAt(8) })).toBe('o2');
    expect(
      pick({ w1: madeAt(9), o2: madeAt(8) }, { channels: [numbers[3]] })
    ).toBe('o3');
  });
});

describe('chooseHostingNumber: a limited number nobody is left on (314)', () => {
  it('is not shared with an agent; an admin may use it', () => {
    const channels = [
      { ...ch('w-limited', 'whapi', true), accessRestricted: true },
    ];
    const pick = (agentRole: string, requestedId: string | null) =>
      chooseHostingNumber({
        channels,
        members: [],
        agentUserId: 'u1',
        agentRole,
        requestedId,
      }).ok;
    expect(pick('agent', null)).toBe(false);
    expect(pick('agent', 'w-limited')).toBe(false);
    expect(pick('admin', 'w-limited')).toBe(true);
  });
});
