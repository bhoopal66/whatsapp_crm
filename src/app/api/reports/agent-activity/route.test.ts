import { beforeEach, describe, expect, it, vi } from 'vitest';

// Agent activity is owners and admins only, and reads assist_audit on
// the service role, so the route must scope every read to the account
// requireRole resolved (the ACTIVE workspace) and refuse before reading.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  from: vi.fn(),
  calls: [] as Array<[string, unknown[]]>,
  result: { data: [] as unknown, error: null as unknown },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('@/lib/groups/server', () => ({
  supabaseAdmin: () => ({ from: mocks.from }),
}));

import { GET } from './route';

const url = (q = '') =>
  new Request(`http://localhost/api/reports/agent-activity${q}`);

function chain() {
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'gte', 'order']) {
    q[m] = (...args: unknown[]) => {
      mocks.calls.push([m, args]);
      return q;
    };
  }
  q.limit = (...args: unknown[]) => {
    mocks.calls.push(['limit', args]);
    return Promise.resolve(mocks.result);
  };
  return q;
}

describe('GET /api/reports/agent-activity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.calls = [];
    mocks.result = { data: [], error: null };
    mocks.requireRole.mockResolvedValue({ accountId: 'account-1' });
    mocks.from.mockImplementation(() => chain());
  });

  it('refuses anyone below admin without reading', async () => {
    mocks.requireRole.mockRejectedValue(new Error('forbidden'));
    const res = await GET(url());
    expect(res.status).toBe(403);
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('answers 400 for an unknown period before reading', async () => {
    const res = await GET(url('?period=1y'));
    expect(res.status).toBe(400);
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('reads only the active account, folds the rows into actions', async () => {
    mocks.result = {
      data: [
        {
          id: 2,
          at: '2026-11-29T08:00:02Z',
          kind: 'execution',
          user_id: 'u1',
          run_id: 'r',
          tool: 'chat_assign',
          pending_id: 'p1',
          outcome: 'executed_ok',
        },
        {
          id: 1,
          at: '2026-11-29T08:00:01Z',
          kind: 'pending',
          user_id: 'u1',
          run_id: 'r',
          tool: 'chat_assign',
          pending_id: 'p1',
          outcome: 'confirmed',
        },
      ],
      error: null,
    };
    const res = await GET(url('?period=30d'));
    expect(res.status).toBe(200);
    expect(mocks.from).toHaveBeenCalledWith('assist_audit');
    expect(mocks.calls).toContainEqual(['eq', ['account_id', 'account-1']]);
    const body = await res.json();
    expect(body.truncated).toBe(false);
    expect(body.actions).toHaveLength(1);
    expect(body.actions[0]).toMatchObject({
      status: 'done',
      approved: true,
      tool: 'chat_assign',
    });
    expect(body.summary).toMatchObject({ proposed: 1, approved: 1, done: 1 });
  });

  it('answers 500 without detail when the read fails', async () => {
    mocks.result = { data: null, error: { message: 'boom' } };
    const res = await GET(url());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Could not load the agent activity',
    });
  });
});
