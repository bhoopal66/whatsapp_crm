import { beforeEach, describe, expect, it, vi } from 'vitest';

// The Submissions report is owners and admins only (migration 445): the
// route asks requireRole('admin') before any query, validates the stuck
// threshold, and computes the period in the account's zone.

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { GET } from './route';

const url = (q = '') =>
  new Request(`http://localhost/api/reports/submissions${q}`);

function reportReturns(result: { data: unknown; error: unknown }) {
  mocks.rpc.mockImplementation((fn: string) =>
    Promise.resolve(
      fn === 'team_activity_limits'
        ? { data: [{ timezone: 'Asia/Dubai' }], error: null }
        : result
    )
  );
}

describe('GET /api/reports/submissions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRole.mockResolvedValue({
      supabase: { rpc: mocks.rpc },
      accountId: 'account-1',
    });
    reportReturns({
      data: {
        stuck_days: 7,
        totals: { open: 3, to_submit: 1, avg_submit_days: 4.5 },
        coordinators: [{ user_id: 'u1', name: 'Amal', stuck: 2 }],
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

  it('answers 400 for an unknown range or threshold before querying', async () => {
    expect((await GET(url('?range=1y'))).status).toBe(400);
    for (const stuck of ['0', '366', 'x', '7.5', '-1']) {
      expect((await GET(url(`?stuck=${stuck}`))).status).toBe(400);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('runs the report in the account zone with the threshold', async () => {
    const res = await GET(url('?range=7d&stuck=14&tz=Europe/London'));
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(res.status).toBe(200);
    const args = mocks.rpc.mock.calls.find(
      (c) => c[0] === 'submission_dashboard'
    )![1];
    expect(args.p_tz).toBe('Asia/Dubai');
    expect(args.p_stuck_days).toBe(14);
    expect(Date.parse(args.p_to)).toBeGreaterThan(Date.parse(args.p_from));
    const body = await res.json();
    expect(body.report.totals).toMatchObject({
      open: 3,
      toSubmit: 1,
      avgSubmitDays: 4.5,
    });
    expect(body.report.coordinators[0]).toMatchObject({
      userId: 'u1',
      stuck: 2,
    });
    expect(body.range).toMatchObject({ preset: '7d', tz: 'Asia/Dubai' });
  });

  it('defaults the threshold to 7 days', async () => {
    await GET(url());
    const args = mocks.rpc.mock.calls.find(
      (c) => c[0] === 'submission_dashboard'
    )![1];
    expect(args.p_stuck_days).toBe(7);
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
      expect((await missing.json()).error).toMatch(/migration 445/);
    }
    reportReturns({ data: null, error: { code: 'XX000', message: 'x' } });
    expect((await GET(url())).status).toBe(500);
  });
});
