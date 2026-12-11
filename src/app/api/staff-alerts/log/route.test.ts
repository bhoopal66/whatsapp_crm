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

import { GET } from './route';

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
const R1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const R2 = 'bbbbbbbb-0000-4000-8000-000000000002';

const get = (qs = '') =>
  GET(new Request(`http://localhost/api/staff-alerts/log${qs}`));

function send(
  id: string,
  account_id: string,
  rule_id: string,
  user_id: string,
  created_at: string
) {
  return {
    id,
    account_id,
    rule_id,
    rule_name: 'r',
    user_id,
    created_at,
    status: 'sent',
    is_test: false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db = fakeDb({
    tables: {
      staff_alert_sends: [
        send('s1', ACC, R1, 'u1', '2026-12-10T06:00:00Z'),
        send('s2', ACC, R2, 'u2', '2026-12-11T06:00:00Z'),
        send('s3', OTHER, R1, 'u1', '2026-12-11T07:00:00Z'),
      ],
      profiles: [
        { account_id: ACC, user_id: 'u1', full_name: 'Sara' },
        { account_id: OTHER, user_id: 'u2', full_name: 'Elsewhere' },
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

describe('GET /api/staff-alerts/log', () => {
  it("lists only the workspace's sends, newest first, with names of the workspace", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const { sends } = await res.json();
    expect(sends.map((s: { id: string }) => s.id)).toEqual(['s2', 's1']);
    expect(sends.map((s: { full_name: string | null }) => s.full_name)).toEqual(
      [null, 'Sara']
    );
  });

  it('filters by rule and limits', async () => {
    let { sends } = await (await get(`?rule_id=${R1}`)).json();
    expect(sends.map((s: { id: string }) => s.id)).toEqual(['s1']);
    ({ sends } = await (await get('?limit=1')).json());
    expect(sends.map((s: { id: string }) => s.id)).toEqual(['s2']);
  });

  it('refuses a bad rule id or limit', async () => {
    for (const qs of [
      '?rule_id=x',
      '?limit=0',
      '?limit=201',
      '?limit=abc',
      '?limit=1.5',
    ]) {
      expect((await get(qs)).status).toBe(400);
    }
  });

  it('answers an empty log before 415 is applied', async () => {
    mocks.db.errors = { 'staff_alert_sends:select': { code: '42P01' } };
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sends: [] });
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    expect((await get()).status).toBe(403);
  });
});
