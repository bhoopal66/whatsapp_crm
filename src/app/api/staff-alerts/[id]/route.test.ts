import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeClient, fakeDb, type FakeDb } from '../test-db';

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

import { DELETE, PATCH, PUT } from './route';

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
const WHAPI = 'cccccccc-0000-4000-8000-000000000001';
const MINE = 'bbbbbbbb-0000-4000-8000-000000000001';
const THEIRS = 'bbbbbbbb-0000-4000-8000-000000000002';

const draft = {
  name: 'Renamed',
  channel_id: WHAPI,
  message_text: 'Hi',
  check_time: '09:15',
};

function req(method: string, body?: unknown) {
  return new Request('http://localhost/x', {
    method,
    body:
      body === undefined
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body),
  });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db = fakeDb({
    tables: {
      whatsapp_config: [
        { id: WHAPI, account_id: ACC, provider: 'whapi', is_personal: false },
      ],
      staff_alert_rules: [
        {
          id: MINE,
          account_id: ACC,
          name: 'Old',
          enabled: false,
          check_time: '10:30:00',
          count_from: '00:00:00',
          days: [1],
        },
        {
          id: THEIRS,
          account_id: OTHER,
          name: 'Theirs',
          enabled: false,
          check_time: '10:30:00',
          count_from: '00:00:00',
          days: [1],
        },
      ],
    },
  });
  mocks.requireRole.mockResolvedValue({
    supabase: fakeClient(mocks.db),
    accountId: ACC,
    userId: 'u',
    role: 'admin',
  });
});

describe('PUT /api/staff-alerts/[id]', () => {
  it('replaces the rule and returns it with HH:MM times', async () => {
    const res = await PUT(req('PUT', draft), ctx(MINE));
    expect(res.status).toBe(200);
    const { rule } = await res.json();
    expect(rule).toMatchObject({
      id: MINE,
      name: 'Renamed',
      check_time: '09:15',
      count_from: '00:00',
    });
  });

  it("is a 404 for another workspace's rule, untouched", async () => {
    const res = await PUT(req('PUT', draft), ctx(THEIRS));
    expect(res.status).toBe(404);
    expect(mocks.db.tables.staff_alert_rules[1].name).toBe('Theirs');
  });

  it('refuses a bad id, a bad rule and maps a trigger refusal', async () => {
    expect((await PUT(req('PUT', draft), ctx('x'))).status).toBe(400);
    const bad = await PUT(
      req('PUT', { ...draft, check_time: '25:00' }),
      ctx(MINE)
    );
    expect(bad.status).toBe(400);
    expect((await bad.json()).field).toBe('check_time');
    mocks.db.errors = {
      'staff_alert_rules:update': { code: '22023', hint: 'channel_unusable' },
    };
    const res = await PUT(req('PUT', draft), ctx(MINE));
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('channel_id');
  });
});

describe('PATCH /api/staff-alerts/[id]', () => {
  it('switches the rule on', async () => {
    const res = await PATCH(req('PATCH', { enabled: true }), ctx(MINE));
    expect(res.status).toBe(200);
    expect((await res.json()).rule).toMatchObject({
      enabled: true,
      check_time: '10:30',
    });
    expect(mocks.db.writes).toEqual([
      ['staff_alert_rules:update', { enabled: true }],
    ]);
  });

  it('accepts only { enabled: boolean }', async () => {
    for (const body of [
      'nope',
      {},
      { enabled: 'yes' },
      { enabled: true, name: 'x' },
      [true],
    ]) {
      expect((await PATCH(req('PATCH', body), ctx(MINE))).status).toBe(400);
    }
    expect(
      (await PATCH(req('PATCH', { enabled: true }), ctx('x'))).status
    ).toBe(400);
    expect(mocks.db.writes).toEqual([]);
  });

  it("is a 404 for another workspace's rule", async () => {
    expect(
      (await PATCH(req('PATCH', { enabled: true }), ctx(THEIRS))).status
    ).toBe(404);
    expect(mocks.db.tables.staff_alert_rules[1].enabled).toBe(false);
  });
});

describe('DELETE /api/staff-alerts/[id]', () => {
  it('deletes the rule', async () => {
    const res = await DELETE(req('DELETE'), ctx(MINE));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.db.tables.staff_alert_rules.map((r) => r.id)).toEqual([
      THEIRS,
    ]);
  });

  it("is a 404 for another workspace's or a missing rule, and 400 for a bad id", async () => {
    expect((await DELETE(req('DELETE'), ctx(THEIRS))).status).toBe(404);
    expect(mocks.db.tables.staff_alert_rules).toHaveLength(2);
    expect((await DELETE(req('DELETE'), ctx('x'))).status).toBe(400);
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    expect((await DELETE(req('DELETE'), ctx(MINE))).status).toBe(403);
    expect(
      (await PATCH(req('PATCH', { enabled: true }), ctx(MINE))).status
    ).toBe(403);
    expect((await PUT(req('PUT', draft), ctx(MINE))).status).toBe(403);
  });
});
