import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CaseStoreError } from '@/lib/cases/store';
import type { SubmissionGroup } from '@/lib/submission-groups/store';

const m = vi.hoisted(() => ({
  rpc: vi.fn(),
  // case_submission_whatsapp_groups (136); the existing tests run with groups on.
  groupsSetting: { data: true, error: null } as {
    data: unknown;
    error: unknown;
  },
  members: [] as { config_id: string; user_id: string }[],
  // sg_bank_coordinators (142).
  // Rows of coordinator_banks for the case's agent.
  coordinatorBanks: { data: [], error: null } as {
    data: unknown;
    error: unknown;
  },
  bankCoordinators: { data: [], error: null } as {
    data: unknown;
    error: unknown;
  },
  store: {
    findByRef: vi.fn(),
    listAccess: vi.fn(),
    contactConsent: vi.fn(),
    noteInvite: vi.fn(),
    get: vi.fn(),
  },
  service: { openForSubmission: vi.fn(), sendWelcomeIfDue: vi.fn() },
  findOrCreateContact: vi.fn(),
  loadChannels: vi.fn(),
  sendInviteLink: vi.fn(),
  cases: { open: vi.fn(), get: vi.fn() },
  caseStore: vi.fn(),
}));

const db = {
  rpc: m.rpc,
  from: () => {
    const q = {
      select: () => q,
      eq: () => q,
      in: async () => ({ data: m.members, error: null }),
      limit: async () => m.coordinatorBanks,
    };
    return q;
  },
};

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    accountId: 'acct-1',
    supabase: db,
    keyId: 'key-1',
  })),
}));
vi.mock('@/lib/submission-groups/server', () => ({
  submissionGroupStore: () => m.store,
  submissionGroupService: () => m.service,
}));
vi.mock('@/lib/api/v1/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/v1/contacts')>()),
  resolveAuditUserId: vi.fn(async () => 'owner-1'),
  findOrCreateContact: m.findOrCreateContact,
}));
vi.mock('@/lib/whatsapp/channels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: m.loadChannels,
}));
vi.mock('@/lib/whatsapp/groups', () => ({ sendInviteLink: m.sendInviteLink }));
vi.mock('@/lib/cases/server', () => ({ caseStore: m.caseStore }));

import { POST } from './route';

const post = (body: unknown) =>
  POST(
    new Request('http://x/api/v1/submission-groups', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

const body = {
  submission_id: 'SUB-1',
  customer: { phone: '+971 50 123 4567', name: 'Jane' },
  agent_email: 'agent@x.com',
  coordinator_email: 'coord@x.com',
};

const group = (over: Partial<SubmissionGroup> = {}): SubmissionGroup =>
  ({
    id: 'g1',
    accountId: 'acct-1',
    submissionRef: 'SUB-1',
    contactId: 'c1',
    channelId: 'w1',
    waMode: 'group',
    subject: 'Jane · SUB-1',
    coordinatorPhone: null,
    status: 'ACTIVE',
    waGroupId: '120363000000000001@g.us',
    inviteLink: 'https://chat.whatsapp.com/CODE1',
    submissionStatus: null,
    createdAt: new Date('2026-10-16T10:00:00Z'),
    lastActivityAt: new Date('2026-10-16T10:00:00Z'),
    endedAt: null,
    endReason: null,
    waCreateError: null,
    waClosedAt: null,
    waCloseError: null,
    inviteSentAt: null,
    inviteSendError: null,
    ...over,
  }) as SubmissionGroup;

beforeEach(() => {
  vi.clearAllMocks();
  m.members = [];
  m.coordinatorBanks = { data: [], error: null };
  m.groupsSetting = { data: true, error: null };
  m.bankCoordinators = { data: [], error: null };
  const staffRows = {
    data: [
      {
        email: 'agent@x.com',
        user_id: 'u-agent',
        role: 'agent',
        full_name: 'A',
      },
      {
        email: 'coord@x.com',
        user_id: 'u-coord',
        role: 'agent',
        full_name: 'C',
      },
    ],
    error: null,
  };
  m.rpc.mockImplementation(async (fn: string) =>
    fn === 'case_submission_whatsapp_groups'
      ? m.groupsSetting
      : fn === 'sg_bank_coordinators'
        ? m.bankCoordinators
        : staffRows
  );
  m.store.findByRef.mockResolvedValue(null);
  m.store.listAccess.mockResolvedValue([
    { userId: 'u-agent', label: 'agent' },
    { userId: 'u-coord', label: 'coordinator' },
  ]);
  m.store.contactConsent.mockResolvedValue({
    allowed: true,
    phone: '971501234567',
  });
  m.findOrCreateContact.mockResolvedValue({ id: 'c1', created: false });
  m.loadChannels.mockResolvedValue([
    { id: 'm1', provider: 'meta', isPrimary: true },
    { id: 'w1', provider: 'whapi', isPrimary: true },
  ]);
  m.service.openForSubmission.mockResolvedValue({
    consentRequired: false,
    created: true,
    group: group(),
    inviteLink: 'https://chat.whatsapp.com/CODE1',
    refusedParticipants: [],
  });
  m.sendInviteLink.mockResolvedValue({});
  m.service.sendWelcomeIfDue.mockResolvedValue(null);
  m.store.noteInvite.mockResolvedValue(true);
  m.store.get.mockResolvedValue(null);
  m.caseStore.mockReturnValue(m.cases);
  m.cases.open.mockResolvedValue({ caseId: 'case-1', created: true });
  m.cases.get.mockResolvedValue({
    id: 'case-1',
    stage: 'Submitted',
    bankCode: 'MASHREQ',
    product: 'Personal loan',
    amount: '1500.50',
  });
});

describe('POST /api/v1/submission-groups', () => {
  it('opens the group on the Whapi number with the labelled access list', async () => {
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.rpc).toHaveBeenCalledWith('sg_staff_by_email', {
      p_account: 'acct-1',
      p_emails: ['agent@x.com', 'coord@x.com'],
    });
    expect(m.service.openForSubmission).toHaveBeenCalledWith({
      accountId: 'acct-1',
      submissionRef: 'SUB-1',
      contactId: 'c1',
      channelId: 'w1',
      subject: 'Jane x Taamul Credit',
      coordinatorPhone: null,
      coordinatorPhones: [],
      access: [
        { userId: 'u-agent', label: 'agent' },
        { userId: 'u-coord', label: 'coordinator' },
      ],
      keyId: 'key-1',
      // 141: the request's customer.name, kept on the group.
      customerName: 'Jane',
    });
    const { data } = await res.json();
    expect(data).toMatchObject({
      id: 'g1',
      submission_id: 'SUB-1',
      status: 'ACTIVE',
      channel_id: 'w1',
      contact_id: 'c1',
      whatsapp: {
        group_id: '120363000000000001@g.us',
        pending: false,
        invite_sent: false,
      },
      access: [
        { email: 'agent@x.com', user_id: 'u-agent', label: 'agent' },
        { email: 'coord@x.com', user_id: 'u-coord', label: 'coordinator' },
      ],
    });
    expect(m.sendInviteLink).not.toHaveBeenCalled();
    expect(m.store.noteInvite).not.toHaveBeenCalled();
    expect(data.whatsapp.invite_sent_at).toBeNull();
  });

  it('opens it on the phone whose turn it is, whoever may start chats from it (466, 476)', async () => {
    const ids = ['w1', 'o2', 'o3'];
    m.loadChannels.mockResolvedValue(
      ids.map((id) => ({
        id,
        provider: id === 'w1' ? 'whapi' : 'openwa',
        isPrimary: id === 'w1',
      }))
    );
    m.members = ids.map((config_id) => ({ config_id, user_id: 'u-other' }));
    const answer = m.rpc.getMockImplementation()!;
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'wa_number_load'
        ? {
            data: {
              on: true,
              numbers: ids.map((id, i) => ({
                id,
                last_group_at: `2026-12-23T${[12, 9, 10][i]}:00:00Z`,
              })),
            },
            error: null,
          }
        : answer(fn)
    );
    expect((await post(body)).status).toBe(201);
    expect(m.service.openForSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'o2' })
    );
    expect(m.service.openForSubmission.mock.calls[0][0].waMode).not.toBe(
      'none'
    );
  });

  it('links the Compass contact with the key account, contact and phone digits', async () => {
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.rpc).toHaveBeenCalledWith('compass_link_contact_by_phone', {
      p_account: 'acct-1',
      p_contact: 'c1',
      p_phone_digits: '971501234567',
    });
  });

  it('skips the Compass link when the group has no contact', async () => {
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group({ contactId: null }),
      inviteLink: null,
      refusedParticipants: [],
    });
    await post(body);
    expect(m.rpc).not.toHaveBeenCalledWith(
      'compass_link_contact_by_phone',
      expect.anything()
    );
  });

  it.each(['error', 'throw'])(
    'answers the same when the Compass link fails by %s',
    async (mode) => {
      const ref = await (await post(body)).json();
      const staff = await m.rpc('sg_staff_by_email');
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      m.rpc.mockImplementation(async (fn: string) => {
        if (fn !== 'compass_link_contact_by_phone') return staff;
        if (mode === 'throw') throw new Error('boom');
        return { data: null, error: { message: 'boom' } };
      });
      const res = await post(body);
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual(ref);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    }
  );

  it('opens the case with the parsed details and returns it', async () => {
    const res = await post({
      ...body,
      bank: 'mashreq',
      product: 'Personal loan',
      amount: '1500.5',
    });
    expect(res.status).toBe(201);
    expect(m.caseStore).toHaveBeenCalledWith('acct-1');
    expect(m.cases.open).toHaveBeenCalledWith(
      'g1',
      {
        bankCode: 'MASHREQ',
        bankName: 'Mashreq',
        product: 'Personal loan',
        amount: '1500.5',
      },
      null
    );
    expect(m.cases.get).toHaveBeenCalledWith('case-1');
    expect((await res.json()).data.case).toEqual({
      id: 'case-1',
      created: true,
      stage: 'Submitted',
      bank: 'MASHREQ',
      product: 'Personal loan',
      amount: '1500.50',
    });
  });

  it('passes no bank name for an unknown bank code, and nulls for absent details', async () => {
    await post({ ...body, bank: 'NEWBANK' });
    expect(m.cases.open).toHaveBeenCalledWith(
      'g1',
      { bankCode: 'NEWBANK', bankName: null, product: null, amount: null },
      null
    );
  });

  it('sends the welcome message after the case is opened, for a ready group', async () => {
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.service.sendWelcomeIfDue).toHaveBeenCalledWith('g1');
    expect(m.cases.open.mock.invocationCallOrder[0]).toBeLessThan(
      m.service.sendWelcomeIfDue.mock.invocationCallOrder[0]
    );
  });

  it('sends no welcome for a group still pending, and a throwing welcome never fails the request', async () => {
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group({ waGroupId: null }),
      inviteLink: null,
      refusedParticipants: [],
    });
    expect((await post(body)).status).toBe(202);
    expect(m.service.sendWelcomeIfDue).not.toHaveBeenCalled();

    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group(),
      inviteLink: null,
      refusedParticipants: [],
    });
    m.service.sendWelcomeIfDue.mockRejectedValue(new Error('boom'));
    expect((await post(body)).status).toBe(201);
    err.mockRestore();
  });

  it('still answers 201 with case null when the case cannot be opened', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.cases.open.mockRejectedValue(new CaseStoreError('case_open', '57014'));
    const res = await post({ ...body, product: 'Secret product' });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data.case).toBeNull();
    expect(data.id).toBe('g1');
    // Exactly one line: the group, the function and the SQLSTATE.
    expect(err.mock.calls).toEqual([
      [
        '[api/v1/submission-groups] case open for group g1:',
        'cases: case_open failed (57014)',
      ],
    ]);
    err.mockRestore();
  });

  it('a 400 for a malformed case field names it and opens nothing', async () => {
    const res = await post({ ...body, amount: -1 });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain("'amount'");
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
    expect(m.cases.open).not.toHaveBeenCalled();
  });

  it('refuses a bad body with 400 and opens nothing', async () => {
    const res = await post({ ...body, submission_id: '' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('bad_request');
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
  });

  it('names an unknown staff email with 422 unknown_user', async () => {
    m.rpc.mockResolvedValue({
      data: [
        {
          email: 'agent@x.com',
          user_id: 'u-agent',
          role: 'agent',
          full_name: null,
        },
      ],
      error: null,
    });
    const res = await post(body);
    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error.code).toBe('unknown_user');
    expect(error.message).toContain('coordinator_email');
    expect(m.findOrCreateContact).not.toHaveBeenCalled();
  });

  it('refuses the same person under two labels', async () => {
    const res = await post({ ...body, team_lead_email: 'AGENT@x.com' });
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('duplicate_user');
  });

  describe('a case a coordinator or admin filed gets no group', () => {
    const noGroup = () =>
      expect(m.service.openForSubmission).toHaveBeenCalledWith(
        expect.objectContaining({ waMode: 'none', channelId: null })
      );

    it('when Compass names them as both agent and coordinator', async () => {
      await post({ ...body, coordinator_email: 'AGENT@x.com' });
      noGroup();
      const open = m.service.openForSubmission.mock.calls[0][0];
      expect(open.access).toEqual([{ userId: 'u-agent', label: 'agent' }]);
    });

    it('when the agent holds banks as a coordinator', async () => {
      m.coordinatorBanks = { data: [{ user_id: 'u-agent' }], error: null };
      await post(body);
      noGroup();
    });

    const agentRole = (role: string) =>
      m.rpc.mockImplementation(async (fn: string) =>
        fn === 'case_submission_whatsapp_groups'
          ? m.groupsSetting
          : fn === 'sg_bank_coordinators'
            ? m.bankCoordinators
            : {
                data: [
                  {
                    email: 'agent@x.com',
                    user_id: 'u-agent',
                    role,
                    full_name: 'A',
                  },
                  {
                    email: 'coord@x.com',
                    user_id: 'u-coord',
                    role: 'agent',
                    full_name: 'C',
                  },
                ],
                error: null,
              }
      );

    it.each(['admin', 'owner'])('when the agent is an %s', async (role) => {
      agentRole(role);
      const res = await post(body);
      expect(res.status).toBe(201);
      noGroup();
    });

    it('opens a group for a team leader', async () => {
      agentRole('team_leader');
      await post(body);
      expect(m.service.openForSubmission).not.toHaveBeenCalledWith(
        expect.objectContaining({ waMode: 'none' })
      );
    });

    it('opens a group for an agent who is not a coordinator', async () => {
      await post(body);
      expect(m.service.openForSubmission).not.toHaveBeenCalledWith(
        expect.objectContaining({ waMode: 'none' })
      );
    });

    it('answers 500 and opens nothing if the check fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      m.coordinatorBanks = { data: null, error: { message: 'boom' } };
      const res = await post(body);
      expect(res.status).toBe(500);
      expect(m.service.openForSubmission).not.toHaveBeenCalled();
    });
  });

  it.each(['opted_out', 'do_not_contact'] as const)(
    'refuses a %s customer with 409 consent_required',
    async (reason) => {
      m.store.contactConsent.mockResolvedValue({
        allowed: false,
        phone: '971501234567',
        reason,
      });
      const res = await post(body);
      expect(res.status).toBe(409);
      expect((await res.json()).error.code).toBe('consent_required');
      expect(m.service.openForSubmission).not.toHaveBeenCalled();
    }
  );

  it('creates the contact with the customer name when absent', async () => {
    await post(body);
    expect(m.findOrCreateContact).toHaveBeenCalledWith(
      db,
      'acct-1',
      'owner-1',
      { phone: '971501234567', name: 'Jane' }
    );
  });

  it('answers 422 no_whapi_number when no company phone is connected', async () => {
    m.loadChannels.mockResolvedValue([
      { id: 'm1', provider: 'meta', isPrimary: true },
    ]);
    const res = await post(body);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('no_whapi_number');
    expect(m.findOrCreateContact).not.toHaveBeenCalled();
  });

  it("opens the case with no group when the number asked for is someone else's", async () => {
    m.members = [{ config_id: 'w1', user_id: 'u-other' }];
    const res = await post({
      ...body,
      channel_id: '00000000-0000-4000-8000-000000000001',
    });
    expect(res.status).toBe(201);
    expect(m.service.openForSubmission.mock.calls[0][0]).toMatchObject({
      waMode: 'none',
      channelId: null,
    });
    expect(m.store.contactConsent).not.toHaveBeenCalled();
  });

  it('opens the case with no group when the agent has no number of their own', async () => {
    m.members = [{ config_id: 'w1', user_id: 'u-other' }];
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.service.openForSubmission.mock.calls[0][0]).toMatchObject({
      waMode: 'none',
      channelId: null,
    });
  });

  it('returns an existing group (200) without re-resolving staff', async () => {
    m.store.findByRef.mockResolvedValue(group());
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: false,
      group: group(),
      inviteLink: group().inviteLink,
      refusedParticipants: [],
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(m.rpc).not.toHaveBeenCalledWith(
      'sg_staff_by_email',
      expect.anything()
    );
    expect(m.service.openForSubmission).toHaveBeenCalledWith(
      expect.objectContaining({ submissionRef: 'SUB-1', channelId: 'w1' })
    );
  });

  it("a repeat call that names another number links only the group's own customer", async () => {
    m.store.findByRef.mockResolvedValue(group());
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: false,
      group: group(),
      inviteLink: group().inviteLink,
      refusedParticipants: [],
    });
    m.store.contactConsent.mockResolvedValue({
      allowed: true,
      phone: '+971 50 123 4567',
    });
    const res = await post({
      ...body,
      customer: { phone: '+971 55 999 9999', name: 'Someone' },
    });
    expect(res.status).toBe(200);
    expect(m.store.contactConsent).toHaveBeenCalledWith('c1');
    const linked = m.rpc.mock.calls.filter(
      ([fn]) => fn === 'compass_link_contact_by_phone'
    );
    expect(linked.map(([, args]) => args.p_phone_digits)).toEqual([
      '971501234567',
    ]);
  });

  it('a repeat call (200) fills the case through open() and returns it', async () => {
    m.store.findByRef.mockResolvedValue(group());
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: false,
      group: group(),
      inviteLink: group().inviteLink,
      refusedParticipants: [],
    });
    m.cases.open.mockResolvedValue({ caseId: 'case-1', created: false });
    const res = await post({ ...body, amount: 1500.5 });
    expect(res.status).toBe(200);
    expect(m.cases.open).toHaveBeenCalledWith(
      'g1',
      expect.objectContaining({ amount: '1500.5' }),
      null
    );
    expect((await res.json()).data.case).toMatchObject({
      id: 'case-1',
      created: false,
    });
  });

  it('answers the invite the service sent, and sends none of its own', async () => {
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group({ inviteSentAt: new Date('2026-10-16T10:01:00Z') }),
      inviteLink: 'https://chat.whatsapp.com/CODE1',
      refusedParticipants: ['971501234567'],
      inviteSent: true,
    });
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.sendInviteLink).not.toHaveBeenCalled();
    expect(m.store.noteInvite).not.toHaveBeenCalled();
    const { data } = await res.json();
    expect(data.whatsapp).toMatchObject({
      invite_sent: true,
      invite_sent_at: '2026-10-16T10:01:00.000Z',
      refused_participants: ['971501234567'],
    });
  });

  it('answers 201 with invite_sent_at null when the record failed', async () => {
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group(),
      inviteLink: 'https://chat.whatsapp.com/CODE1',
      refusedParticipants: ['971501234567'],
      inviteSent: true,
    });
    const res = await post(body);
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data.whatsapp).toMatchObject({
      invite_sent: true,
      invite_sent_at: null,
    });
  });

  it('reports invite_sent false when the invite send failed', async () => {
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: group(),
      inviteLink: 'https://chat.whatsapp.com/CODE1',
      refusedParticipants: ['971501234567@s.whatsapp.net'],
      inviteSent: false,
    });
    const res = await post(body);
    expect(res.status).toBe(201);
    expect((await res.json()).data.whatsapp.invite_sent).toBe(false);
  });

  it('answers 202 pending, never 5xx, when WhatsApp cannot create the group', async () => {
    m.service.openForSubmission.mockRejectedValue(
      new Error('whapi 500: internal secret wording')
    );
    m.store.findByRef
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(group({ waGroupId: null, inviteLink: null }));
    const res = await post(body);
    expect(res.status).toBe(202);
    const text = await res.text();
    expect(text).not.toContain('secret wording');
    expect(JSON.parse(text).data.whatsapp).toMatchObject({
      pending: true,
      group_id: null,
      error: expect.any(String),
    });
    expect(m.cases.open).toHaveBeenCalledWith('g1', expect.any(Object), null);
    expect(JSON.parse(text).data.case).toMatchObject({ id: 'case-1' });
  });

  it('answers a generic 500 when no row was written', async () => {
    m.service.openForSubmission.mockRejectedValue(new Error('db down: detail'));
    const res = await post(body);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('detail');
  });
});

describe("POST /api/v1/submission-groups adds the bank's coordinators (142)", () => {
  const withBank = { ...body, bank: 'MASHREQ' };
  const openInput = () => m.service.openForSubmission.mock.calls[0][0];

  it('adds them to access (a named coordinator once) and their numbers to the group', async () => {
    m.bankCoordinators = {
      data: [
        { user_id: 'u-coord', phone: '971550000001' },
        { user_id: 'u-bank', phone: '971550000002' },
        { user_id: 'u-nophone', phone: null },
      ],
      error: null,
    };
    const res = await post(withBank);
    expect(res.status).toBe(201);
    expect(m.rpc).toHaveBeenCalledWith('sg_bank_coordinators', {
      p_account: 'acct-1',
      p_bank: 'MASHREQ',
    });
    expect(openInput().access).toEqual([
      { userId: 'u-agent', label: 'agent' },
      { userId: 'u-coord', label: 'coordinator' },
      { userId: 'u-bank', label: 'coordinator' },
      { userId: 'u-nophone', label: 'coordinator' },
    ]);
    expect(openInput().coordinatorPhones).toEqual([
      '971550000001',
      '971550000002',
    ]);
  });

  it("dedupes the request's coordinator_phone against them and never adds the customer", async () => {
    m.bankCoordinators = {
      data: [
        { user_id: 'u-bank', phone: '971550000002' },
        { user_id: 'u-cust', phone: '971501234567' },
      ],
      error: null,
    };
    await post({ ...withBank, coordinator_phone: '+971 55 000 0002' });
    expect(openInput().coordinatorPhone).toBe('971550000002');
    expect(openInput().coordinatorPhones).toEqual(['971550000002']);
  });

  it('keeps at most 5 numbers, the request number first so the cap never cuts it', async () => {
    m.bankCoordinators = {
      data: [1, 2, 3, 4, 5, 6].map((n) => ({
        user_id: `u-${n}`,
        phone: `97155000000${n}`,
      })),
      error: null,
    };
    await post({ ...withBank, coordinator_phone: '+971 55 000 0009' });
    expect(openInput().coordinatorPhones).toEqual([
      '971550000009',
      '971550000001',
      '971550000002',
      '971550000003',
      '971550000004',
    ]);
  });

  it('looks nothing up without a bank', async () => {
    await post(body);
    expect(m.rpc).not.toHaveBeenCalledWith(
      'sg_bank_coordinators',
      expect.anything()
    );
  });

  it('answers 500 and creates no contact when the lookup fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.bankCoordinators = { data: null, error: { message: 'boom' } };
    const res = await post(withBank);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
    expect(m.loadChannels).not.toHaveBeenCalled();
    expect(m.findOrCreateContact).not.toHaveBeenCalled();
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
  });

  it('looks nothing up with WhatsApp groups off', async () => {
    m.groupsSetting = { data: false, error: null };
    m.bankCoordinators = {
      data: [{ user_id: 'u-bank', phone: '971550000002' }],
      error: null,
    };
    await post(withBank);
    expect(m.rpc).not.toHaveBeenCalledWith(
      'sg_bank_coordinators',
      expect.anything()
    );
    expect(openInput()).toMatchObject({ waMode: 'none' });
    expect(openInput().coordinatorPhones).toBeUndefined();
  });
});

describe('POST /api/v1/submission-groups with WhatsApp groups off (136)', () => {
  const recordOnly = (over: Partial<SubmissionGroup> = {}) =>
    group({
      channelId: null,
      waMode: 'none',
      waGroupId: null,
      inviteLink: null,
      ...over,
    });

  beforeEach(() => {
    m.groupsSetting = { data: false, error: null };
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: true,
      group: recordOnly(),
      inviteLink: null,
      refusedParticipants: [],
    });
  });

  it('opens the CRM record (201, mode none) with no phone connected', async () => {
    m.loadChannels.mockResolvedValue([
      { id: 'm1', provider: 'meta', isPrimary: true },
    ]);
    const res = await post({
      ...body,
      channel_id: '00000000-0000-4000-8000-000000000001',
    });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.whatsapp).toMatchObject({
      mode: 'none',
      pending: false,
      group_id: null,
    });
    expect(json.data.case).toMatchObject({ id: 'case-1' });
    expect(m.rpc).toHaveBeenCalledWith('case_submission_whatsapp_groups', {
      p_account: 'acct-1',
    });
    expect(m.loadChannels).not.toHaveBeenCalled();
    expect(m.service.openForSubmission).toHaveBeenCalledWith(
      expect.objectContaining({
        contactId: 'c1',
        channelId: null,
        waMode: 'none',
        access: [
          { userId: 'u-agent', label: 'agent' },
          { userId: 'u-coord', label: 'coordinator' },
        ],
        customerName: 'Jane',
      })
    );
    expect(m.sendInviteLink).not.toHaveBeenCalled();
    expect(m.cases.open).toHaveBeenCalledWith('g1', expect.anything(), null);
    expect(m.rpc).toHaveBeenCalledWith(
      'compass_link_contact_by_phone',
      expect.objectContaining({ p_contact: 'c1' })
    );
  });

  it('still answers 201 for an opted-out customer: nothing is sent', async () => {
    m.store.contactConsent.mockResolvedValue({
      allowed: false,
      reason: 'opted_out',
      phone: '971501234567',
    });
    const res = await post(body);
    expect(res.status).toBe(201);
    expect(m.store.contactConsent).not.toHaveBeenCalled();
  });

  it('still refuses an unknown staff email with 422', async () => {
    m.rpc.mockImplementation(async (fn: string) =>
      fn === 'case_submission_whatsapp_groups'
        ? m.groupsSetting
        : { data: [], error: null }
    );
    const res = await post(body);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('unknown_user');
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
  });

  it('answers 500 and opens nothing when the setting cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.groupsSetting = { data: null, error: { message: 'boom' } };
    const res = await post(body);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe('internal');
    expect(m.findOrCreateContact).not.toHaveBeenCalled();
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
  });

  it('answers a repeat call 200 as the record stands', async () => {
    m.store.findByRef.mockResolvedValue(recordOnly());
    m.service.openForSubmission.mockResolvedValue({
      consentRequired: false,
      created: false,
      group: recordOnly(),
      inviteLink: null,
      refusedParticipants: [],
    });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect((await res.json()).data.whatsapp.mode).toBe('none');
    expect(m.rpc).not.toHaveBeenCalledWith(
      'case_submission_whatsapp_groups',
      expect.anything()
    );
  });

  it('with groups on, still requires a company phone', async () => {
    m.groupsSetting = { data: true, error: null };
    m.loadChannels.mockResolvedValue([
      { id: 'm1', provider: 'meta', isPrimary: true },
    ]);
    const res = await post(body);
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe('no_whapi_number');
    expect(m.service.openForSubmission).not.toHaveBeenCalled();
  });
});
