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

  it('drops the oldest action when the row cap cuts it', async () => {
    const row = (id: number, pending: string | null, outcome: string) => ({
      id,
      at: new Date(Date.UTC(2026, 10, 29, 0, 0, id)).toISOString(),
      kind: 'execution',
      user_id: 'u1',
      run_id: 'r',
      tool: 'chat_assign',
      pending_id: pending,
      outcome,
    });
    // Newest first, one row over the cap; ids 3..2001 are whole actions and
    // id 2 is the tail of p-split whose first row (id 1) fell off the cap.
    const data = [];
    for (let id = 2001; id >= 3; id--) data.push(row(id, null, 'executed_ok'));
    data.push(row(2, 'p-split', 'executed_ok'));
    data.push(row(1, 'p-split', 'executed_ok'));
    mocks.result = { data, error: null };
    const res = await GET(url());
    const body = await res.json();
    expect(body.truncated).toBe(true);
    expect(body.actions).toHaveLength(1999);
    expect(body.actions.some((a: { key: string }) => a.key === 'p-split')).toBe(
      false
    );
  });

  it('drops the cut action even when a late outcome sorts it first', async () => {
    const row = (
      id: number,
      pending: string | null,
      kind: string,
      outcome: string
    ) => ({
      id,
      at: new Date(Date.UTC(2026, 10, 29, 0, 0, id)).toISOString(),
      kind,
      user_id: 'u1',
      run_id: 'r',
      tool: 'chat_assign',
      pending_id: pending,
      outcome,
    });
    // p-late was proposed long ago (id 1, past the cap) and ran just now
    // (id 2001, the newest row): it lists FIRST, so dropping the last
    // action would keep it half-shown and drop a whole one instead.
    const data = [row(2001, 'p-late', 'execution', 'executed_ok')];
    for (let id = 2000; id >= 2; id--)
      data.push(row(id, null, 'execution', 'executed_ok'));
    data.push(row(1, 'p-late', 'pending', 'pending'));
    mocks.result = { data, error: null };
    const res = await GET(url());
    const body = await res.json();
    expect(body.truncated).toBe(true);
    expect(body.actions.some((a: { key: string }) => a.key === 'p-late')).toBe(
      false
    );
    expect(body.actions).toHaveLength(1999);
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
