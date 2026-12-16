import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeClient, fakeDb, type FakeDb } from '../test-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  sendStaffAlert: vi.fn(),
  loadChannels: vi.fn(),
  loadAutomationNumber: vi.fn(),
  db: null as unknown as FakeDb,
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => fakeClient(mocks.db),
}));
vi.mock('@/lib/whatsapp/channels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: mocks.loadChannels,
  loadAutomationNumber: mocks.loadAutomationNumber,
}));
vi.mock('@/lib/staff-alerts/send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/staff-alerts/send')>()),
  sendStaffAlert: mocks.sendStaffAlert,
}));

import { POST } from './route';

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
const ME = 'eeeeeeee-0000-4000-8000-000000000001';
const COLLEAGUE = 'eeeeeeee-0000-4000-8000-000000000002';
const WHAPI = 'cccccccc-0000-4000-8000-000000000001';
const RULE = 'bbbbbbbb-0000-4000-8000-000000000001';
const FOREIGN_RULE = 'bbbbbbbb-0000-4000-8000-000000000002';

const draft = {
  name: 'No calls',
  channel_id: WHAPI,
  message_text: 'Hi {first_name}',
};
const channel = {
  id: WHAPI,
  accountId: ACC,
  provider: 'whapi',
  isPersonal: false,
  status: 'connected',
};

function post(body: unknown) {
  return POST(
    new Request('http://localhost/x', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

function tests(n: number, account_id: string, created_at: string) {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${account_id}${i}`,
    account_id,
    is_test: true,
    created_at,
  }));
}

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.db = fakeDb({
    tables: {
      whatsapp_config: [
        { id: WHAPI, account_id: ACC, provider: 'whapi', is_personal: false },
      ],
      staff_alert_rules: [
        { id: RULE, account_id: ACC },
        { id: FOREIGN_RULE, account_id: OTHER },
      ],
      member_whatsapp_numbers: [
        { account_id: ACC, user_id: COLLEAGUE, phone: '971500000002' },
        { account_id: OTHER, user_id: ME, phone: '971500000003' },
        { account_id: ACC, user_id: ME, phone: '971500000001' },
      ],
      profiles: [
        { account_id: OTHER, user_id: ME, full_name: 'Other Name' },
        { account_id: ACC, user_id: ME, full_name: 'Sara Ali' },
      ],
      staff_alert_sends: [],
    },
    rpc: { staff_alert_record_test: () => ({ data: 'send-id' }) },
  });
  mocks.loadChannels.mockResolvedValue([channel]);
  mocks.loadAutomationNumber.mockResolvedValue(null);
  mocks.sendStaffAlert.mockResolvedValue({
    outcome: 'sent',
    text: 'Hi Sara',
    messageId: 'wamid.1',
  });
  mocks.requireRole.mockResolvedValue({
    supabase: fakeClient(mocks.db),
    accountId: ACC,
    userId: ME,
    role: 'admin',
  });
});

describe('POST /api/staff-alerts/test', () => {
  it("sends to the caller's own number in this workspace and records it", async () => {
    const res = await post({ ...draft, rule_id: RULE });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'sent', text: 'Hi Sara' });
    const [, req] = mocks.sendStaffAlert.mock.calls[0];
    expect(req).toMatchObject({
      accountId: ACC,
      channel,
      phone: '971500000001',
      messageText: 'Hi {first_name}',
      vars: {
        name: 'Sara Ali',
        first_name: 'Sara',
        count: '0',
        rule: 'No calls',
        time: '10:30',
      },
    });
    expect(req.idempotencyKey).toMatch(/^staff-alert-test:[0-9a-f-]{36}$/);
    expect(mocks.loadChannels).toHaveBeenCalledWith(expect.anything(), ACC);
    expect(mocks.db.rpcCalls).toEqual([
      [
        'staff_alert_record_test',
        {
          p_account: ACC,
          p_requested_by: ME,
          p_rule_id: RULE,
          p_rule_name: 'No calls',
          p_status: 'sent',
          p_message_text: 'Hi Sara',
          p_provider_message_id: 'wamid.1',
          p_error: null,
        },
      ],
    ]);
  });

  it('409s when the caller has no number of their own here', async () => {
    mocks.db.tables.member_whatsapp_numbers =
      mocks.db.tables.member_whatsapp_numbers.filter(
        (r) => !(r.account_id === ACC && r.user_id === ME)
      );
    const res = await post(draft);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'no_own_number' });
    expect(mocks.sendStaffAlert).not.toHaveBeenCalled();
  });

  it('429s at the daily test limit of the workspace', async () => {
    const now = new Date().toISOString();
    mocks.db.tables.staff_alert_sends = tests(20, ACC, now);
    const res = await post(draft);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'too_many_tests' });
    expect(mocks.sendStaffAlert).not.toHaveBeenCalled();
  });

  it("counts neither other workspaces' tests nor earlier days'", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    mocks.db.tables.staff_alert_sends = [
      ...tests(20, OTHER, new Date().toISOString()),
      ...tests(20, ACC, old),
      ...tests(19, ACC, new Date().toISOString()),
    ];
    expect((await post(draft)).status).toBe(200);
  });

  it('maps send outcomes and records failures', async () => {
    const cases: [unknown, number][] = [
      [{ outcome: 'failed', text: null, error: 'no_channel' }, 409],
      [{ outcome: 'failed', text: null, error: 'number_disconnected' }, 409],
      [{ outcome: 'skipped', text: null, error: 'number_daily_limit' }, 409],
      [{ outcome: 'failed', text: null, error: 'template_missing' }, 409],
      [
        {
          outcome: 'failed',
          text: null,
          error: 'channel_unusable: the number is gone',
        },
        409,
      ],
      [
        { outcome: 'failed', text: 'Hi', error: 'gateway_refused: blocked' },
        502,
      ],
      [
        { outcome: 'retry', text: 'Hi', error: 'gateway_unavailable: 503' },
        502,
      ],
    ];
    for (const [outcome, status] of cases) {
      mocks.db.rpcCalls.length = 0;
      mocks.sendStaffAlert.mockResolvedValueOnce(outcome);
      const res = await post(draft);
      expect(res.status).toBe(status);
      const { error } = outcome as { error: string };
      expect(await res.json()).toEqual({ error });
      expect(mocks.db.rpcCalls[0][1]).toMatchObject({
        p_status: 'failed',
        p_error: error,
        p_rule_id: null,
      });
    }
  });

  it('names the number that stood in, and nothing else of it', async () => {
    mocks.loadChannels.mockResolvedValue([
      { ...channel, status: 'disconnected' },
      { ...channel, id: 'other', label: 'Phone 2', accessToken: 'secret' },
    ]);
    mocks.sendStaffAlert.mockResolvedValueOnce({
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    });
    const res = await post(draft);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'sent',
      text: 'Hi Sara',
      sent_from: 'Phone 2',
    });
  });

  it('goes out from the number for automatic messages (443)', async () => {
    const auto = { ...channel, id: 'auto', provider: 'openwa', label: 'Robot' };
    mocks.loadAutomationNumber.mockResolvedValue({
      channel: auto,
      fallback: true,
    });
    const res = await post(draft);
    // As expected, so no number is named.
    expect(await res.json()).toEqual({ status: 'sent', text: 'Hi Sara' });
    expect(mocks.loadAutomationNumber).toHaveBeenCalledWith(
      expect.anything(),
      ACC
    );
    expect(mocks.sendStaffAlert.mock.calls[0][1].channel.id).toBe('auto');

    mocks.sendStaffAlert.mockResolvedValueOnce({
      outcome: 'failed',
      text: null,
      error: 'number_disconnected',
    });
    mocks.loadChannels.mockResolvedValue([{ ...channel, label: 'Phone 1' }]);
    expect(await (await post(draft)).json()).toMatchObject({
      sent_from: 'Phone 1',
    });
  });

  it('a rule cannot name the number for automatic messages', async () => {
    mocks.db.tables.whatsapp_config[0].automation_only = true;
    const res = await post(draft);
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('channel_id');
    expect(mocks.sendStaffAlert).not.toHaveBeenCalled();
  });

  it('treats a thrown send as failed and uncertain', async () => {
    mocks.sendStaffAlert.mockRejectedValueOnce(new Error('boom'));
    const res = await post(draft);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/^uncertain/);
  });

  it('a recording error is logged, not fatal', async () => {
    mocks.db.rpc = {
      staff_alert_record_test: () => ({ error: { code: '22023' } }),
    };
    expect((await post(draft)).status).toBe(200);
    expect(errors).toHaveBeenCalled();
  });

  it('a gone channel goes to the engine as null', async () => {
    mocks.loadChannels.mockResolvedValue([]);
    mocks.sendStaffAlert.mockResolvedValueOnce({
      outcome: 'failed',
      text: null,
      error: 'no_channel',
    });
    expect((await post(draft)).status).toBe(409);
    expect(mocks.sendStaffAlert.mock.calls[0][1].channel).toBeNull();
  });

  it("refuses a bad body, a bad or foreign rule id, and a number it can't use", async () => {
    expect((await post('x')).status).toBe(400);
    expect((await post({ ...draft, rule_id: 'x' })).status).toBe(400);
    expect((await post({ ...draft, rule_id: FOREIGN_RULE })).status).toBe(404);
    const res = await post({
      ...draft,
      channel_id: 'cccccccc-0000-4000-8000-000000000009',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('channel_id');
    expect(mocks.sendStaffAlert).not.toHaveBeenCalled();
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    expect((await post(draft)).status).toBe(403);
    expect(mocks.sendStaffAlert).not.toHaveBeenCalled();
  });
});
