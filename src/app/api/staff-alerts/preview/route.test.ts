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

import { POST } from './route';

const ACC = 'aaaaaaaa-0000-4000-8000-000000000001';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/x', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db = fakeDb({
    rpc: {
      staff_alert_preview: () => ({
        data: [
          {
            user_id: 'p1',
            full_name: 'Sara',
            has_number: true,
            observed: 0,
            matched: true,
          },
        ],
      }),
    },
  });
  mocks.requireRole.mockResolvedValue({
    supabase: fakeClient(mocks.db),
    accountId: ACC,
    userId: 'u',
    role: 'admin',
  });
});

describe('POST /api/staff-alerts/preview', () => {
  it('fills a blank name and number, then previews the whole rule', async () => {
    const res = await post({ name: '', channel_id: null, kind: 'messages' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.people).toEqual([
      {
        user_id: 'p1',
        full_name: 'Sara',
        has_number: true,
        observed: 0,
        matched: true,
      },
    ]);
    expect(body.timezone).toBe('Asia/Dubai');
    expect(Number.isNaN(Date.parse(body.as_of))).toBe(false);
    const [name, args] = mocks.db.rpcCalls[0];
    expect(name).toBe('staff_alert_preview');
    expect(args.p_rule).toMatchObject({
      name: 'Preview',
      channel_id: '00000000-0000-0000-0000-000000000000',
      kind: 'messages',
      check_time: '10:30',
      roles: expect.any(Array),
    });
  });

  it('keeps a name and number that are given', async () => {
    const id = 'cccccccc-0000-4000-8000-000000000001';
    await post({ name: 'Mine', channel_id: id });
    expect(mocks.db.rpcCalls[0][1].p_rule).toMatchObject({
      name: 'Mine',
      channel_id: id,
    });
  });

  it('refuses a bad rule without calling the RPC', async () => {
    const res = await post({ kind: 'nope' });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe('kind');
    expect((await post('x')).status).toBe(400);
    expect(mocks.db.rpcCalls).toEqual([]);
  });

  it('maps RPC errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cases: [string, number][] = [
      ['42501', 403],
      ['22023', 400],
      ['XX000', 500],
    ];
    for (const [code, status] of cases) {
      mocks.db.rpc = { staff_alert_preview: () => ({ error: { code } }) };
      expect((await post({})).status).toBe(status);
    }
    spy.mockRestore();
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    expect((await post({})).status).toBe(403);
  });
});
