import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeClient, fakeDb, type FakeDb } from './test-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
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

import { GET, POST } from './route';

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
const WHAPI = 'cccccccc-0000-4000-8000-000000000001';
const PERSONAL = 'cccccccc-0000-4000-8000-000000000002';
const FOREIGN = 'cccccccc-0000-4000-8000-000000000003';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/staff-alerts', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

const draft = {
  name: 'No calls',
  channel_id: WHAPI,
  message_text: 'Hi {name}',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db = fakeDb({
    tables: {
      whatsapp_config: [
        { id: WHAPI, account_id: ACC, provider: 'whapi', is_personal: false },
        { id: PERSONAL, account_id: ACC, provider: 'whapi', is_personal: true },
        {
          id: FOREIGN,
          account_id: OTHER,
          provider: 'whapi',
          is_personal: false,
        },
      ],
      team_activity_settings: [{ account_id: ACC, timezone: 'Europe/London' }],
    },
  });
  mocks.requireRole.mockResolvedValue({
    supabase: fakeClient(mocks.db),
    accountId: ACC,
    userId: 'u',
    role: 'admin',
  });
});

describe('GET /api/staff-alerts', () => {
  it("lists the workspace's rules oldest first with HH:MM times and each latest run", async () => {
    mocks.db.tables.staff_alert_rules = [
      {
        id: 'r2',
        account_id: ACC,
        created_at: '2026-12-02',
        check_time: '11:00:00',
        count_from: '08:30:00',
        days: [1, 2],
      },
      {
        id: 'r1',
        account_id: ACC,
        created_at: '2026-12-01',
        check_time: '10:30:00',
        count_from: '00:00:00',
        days: ['3'],
      },
      {
        id: 'rx',
        account_id: OTHER,
        created_at: '2026-12-01',
        check_time: '10:30:00',
        count_from: '00:00:00',
        days: [1],
      },
    ];
    mocks.db.tables.staff_alert_runs = [
      {
        rule_id: 'r1',
        account_id: ACC,
        local_date: '2026-12-09',
        ran_at: '2026-12-09T06:30:00Z',
        matched: 1,
      },
      {
        rule_id: 'r1',
        account_id: ACC,
        local_date: '2026-12-10',
        ran_at: '2026-12-10T06:30:00Z',
        matched: 2,
      },
      {
        rule_id: 'rx',
        account_id: OTHER,
        local_date: '2026-12-11',
        ran_at: '2026-12-11T06:30:00Z',
        matched: 9,
      },
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.timezone).toBe('Europe/London');
    expect(body.rules.map((r: { id: string }) => r.id)).toEqual(['r1', 'r2']);
    expect(body.rules[0]).toMatchObject({
      check_time: '10:30',
      count_from: '00:00',
      days: [3],
    });
    expect(body.rules[1]).toMatchObject({
      check_time: '11:00',
      count_from: '08:30',
    });
    expect(body.runs).toEqual([
      {
        rule_id: 'r1',
        account_id: ACC,
        local_date: '2026-12-10',
        ran_at: '2026-12-10T06:30:00Z',
        matched: 2,
      },
    ]);
  });

  it('answers empty lists before 415 is applied', async () => {
    for (const code of ['42P01', 'PGRST205']) {
      mocks.db.errors = { 'staff_alert_rules:select': { code } };
      const res = await GET();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        rules: [],
        runs: [],
        timezone: 'Europe/London',
      });
    }
  });

  it('500s on another read error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.db.errors = { 'staff_alert_rules:select': { code: 'XX000' } };
    expect((await GET()).status).toBe(500);
    spy.mockRestore();
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    expect((await GET()).status).toBe(403);
    expect((await post(draft)).status).toBe(403);
  });
});

describe('POST /api/staff-alerts', () => {
  it('inserts in the active workspace and answers 201 with the rule normalised', async () => {
    const res = await post(draft);
    expect(res.status).toBe(201);
    const { rule } = await res.json();
    expect(rule).toMatchObject({
      name: 'No calls',
      account_id: ACC,
      check_time: '10:30',
      enabled: false,
    });
    expect(mocks.db.tables.staff_alert_rules).toHaveLength(1);
    expect(mocks.db.tables.staff_alert_rules[0].account_id).toBe(ACC);
  });

  it('refuses a bad rule with its field', async () => {
    let res = await post('not json');
    expect(res.status).toBe(400);
    res = await post({ ...draft, name: '' });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('name');
    expect(mocks.db.writes).toEqual([]);
  });

  it("refuses a personal number or another workspace's number", async () => {
    for (const channel_id of [PERSONAL, FOREIGN]) {
      const res = await post({ ...draft, channel_id });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe('channel_id');
    }
    expect(mocks.db.writes).toEqual([]);
  });

  it("refuses a Meta number with another workspace's template", async () => {
    mocks.db.tables.whatsapp_config.push({
      id: 'meta',
      account_id: ACC,
      provider: 'meta',
      is_personal: false,
    });
    const META = 'cccccccc-0000-4000-8000-00000000000a';
    const TPL = 'dddddddd-0000-4000-8000-000000000001';
    mocks.db.tables.whatsapp_config.push({
      id: META,
      account_id: ACC,
      provider: 'meta',
      is_personal: false,
    });
    mocks.db.tables.message_templates = [
      {
        id: TPL,
        account_id: OTHER,
        status: 'APPROVED',
        category: 'UTILITY',
        body_text: 'Hi',
      },
    ];
    const res = await post({
      ...draft,
      channel_id: META,
      message_text: '',
      template_id: TPL,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('template_id');
  });

  it('refuses a template whose header needs its own value', async () => {
    const META = 'cccccccc-0000-4000-8000-00000000000a';
    const TPL = 'dddddddd-0000-4000-8000-000000000001';
    mocks.db.tables.whatsapp_config.push({
      id: META,
      account_id: ACC,
      provider: 'meta',
      is_personal: false,
    });
    mocks.db.tables.message_templates = [
      {
        id: TPL,
        account_id: ACC,
        status: 'APPROVED',
        category: 'UTILITY',
        body_text: 'Hi',
        header_type: 'text',
        header_content: 'For {{1}}',
      },
    ];
    const res = await post({
      ...draft,
      channel_id: META,
      message_text: '',
      template_id: TPL,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      field: 'template_id',
      error: expect.stringMatching(/header needs a value/),
    });
    expect(mocks.db.writes).toEqual([]);
  });

  it("maps the trigger's and CHECKs' refusals", async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: [unknown, number, string | undefined][] = [
      [{ code: '22023', hint: 'too_many_rules' }, 409, undefined],
      [{ code: '22023', hint: 'channel_unusable' }, 400, 'channel_id'],
      [{ code: '22023', hint: 'template_unusable' }, 400, 'template_id'],
      [{ code: '23514' }, 400, undefined],
      [{ code: 'XX000', message: 'raw row' }, 500, undefined],
    ];
    for (const [error, status, field] of cases) {
      mocks.db.errors = { 'staff_alert_rules:insert': error };
      const res = await post(draft);
      expect(res.status).toBe(status);
      const body = await res.json();
      expect(body.field).toBe(field);
      if (status === 500)
        expect(body).toEqual({ error: 'Could not save the rule' });
    }
    expect(JSON.stringify(spy.mock.calls)).not.toContain('raw row');
    spy.mockRestore();
  });
});
