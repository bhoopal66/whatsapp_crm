import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Call quality report is owners and admins only (migration 459):
// the route asks requireRole('admin') before any query and computes the
// period in the account's zone like the funnel report.

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { GET } from './route';

const url = (q = '') =>
  new Request(`http://localhost/api/reports/call-quality${q}`);

function reportReturns(result: { data: unknown; error: unknown }) {
  mocks.rpc.mockImplementation((fn: string) =>
    Promise.resolve(
      fn === 'team_activity_limits'
        ? { data: [{ timezone: 'Asia/Dubai' }], error: null }
        : result
    )
  );
}

describe('GET /api/reports/call-quality', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRole.mockResolvedValue({
      supabase: { rpc: mocks.rpc },
      accountId: 'account-1',
    });
    reportReturns({
      data: {
        rows: [{ user_id: 'u1', name: 'Amal', analysed: 2, avg_score: '6.5' }],
        totals: { analysed: 2 },
      },
      error: null,
    });
  });

  it('refuses anyone below admin without querying', async () => {
    mocks.requireRole.mockRejectedValue(new Error('forbidden'));
    const res = await GET(url());
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('answers 400 for an unknown range before querying', async () => {
    const res = await GET(url('?range=1y'));
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('runs the report in the account zone', async () => {
    const res = await GET(url('?range=7d&tz=Europe/London'));
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(res.status).toBe(200);
    const args = mocks.rpc.mock.calls.find(
      (c) => c[0] === 'call_quality_report'
    )![1];
    expect(args.p_tz).toBe('Asia/Dubai');
    expect(Date.parse(args.p_to)).toBeGreaterThan(Date.parse(args.p_from));
    const body = await res.json();
    expect(body.report.rows[0]).toMatchObject({
      userId: 'u1',
      analysed: 2,
      avgScore: 6.5,
    });
    expect(body.range).toMatchObject({ preset: '7d', tz: 'Asia/Dubai' });
  });

  it('maps the SQL refusals and a missing function', async () => {
    reportReturns({
      data: null,
      error: { code: '42501', message: 'x', hint: 'NOT_ALLOWED' },
    });
    expect((await GET(url())).status).toBe(403);
    reportReturns({
      data: null,
      error: { code: '22023', message: 'x', hint: 'BAD_RANGE' },
    });
    expect((await GET(url())).status).toBe(400);
    for (const code of ['PGRST202', '42883']) {
      reportReturns({ data: null, error: { code, message: 'x' } });
      const missing = await GET(url());
      expect(missing.status).toBe(503);
      expect((await missing.json()).error).toMatch(/migration 459/);
    }
    reportReturns({ data: null, error: { code: 'XX000', message: 'x' } });
    expect((await GET(url())).status).toBe(500);
  });
});
