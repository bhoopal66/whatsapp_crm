import { beforeEach, describe, expect, it, vi } from 'vitest';

// The CSV export takes the same parameters and the same owner/admin gate
// as /api/reports/agent-results, and answers through lib/csv/build.ts.

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('next-intl/server', () => ({
  getLocale: vi.fn(async () => 'en'),
  getTranslations: vi.fn(async ({ namespace }: { namespace: string }) =>
    Object.assign((key: string) => `${namespace}.${key}`, {
      has: (key: string) => key !== 'no_such_role',
    })
  ),
}));

import { GET } from './route';

const url = (q = '') =>
  new Request(`http://localhost/api/reports/agent-results/export${q}`);

describe('GET /api/reports/agent-results/export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireRole.mockResolvedValue({
      supabase: { rpc: mocks.rpc },
      accountId: 'account-1',
    });
    mocks.rpc.mockImplementation((fn: string) =>
      Promise.resolve(
        fn === 'team_activity_limits'
          ? { data: [], error: null }
          : {
              data: {
                rows: [
                  {
                    user_id: 'u1',
                    name: '=HYPERLINK("x")',
                    role: 'agent',
                    submitted: 2,
                    approved: 1,
                    declined: 1,
                    approved_amount: '1234.50',
                    expected_commission: '12.34',
                    messages_sent: 30,
                    calls_made: 4,
                  },
                ],
                totals: { submitted: 2, approved: 1, declined: 1 },
              },
              error: null,
            }
      )
    );
  });

  it('refuses anyone below admin without querying', async () => {
    mocks.requireRole.mockRejectedValue(new Error('forbidden'));
    const res = await GET(url());
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('answers 503 when the database lacks 419', async () => {
    mocks.rpc.mockImplementation((fn: string) =>
      Promise.resolve(
        fn === 'team_activity_limits'
          ? { data: [], error: null }
          : { data: null, error: { code: 'PGRST202', message: 'x' } }
      )
    );
    expect((await GET(url())).status).toBe(503);
  });

  it('downloads a CSV with a header and one row per person', async () => {
    const res = await GET(url('?range=7d'));
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^text\/csv/);
    expect(res.headers.get('Content-Disposition')).toMatch(
      /^attachment; filename="agent-results-7d-\d{4}-\d{2}-\d{2}\.csv"$/
    );
    const lines = (await res.text()).replace(/^﻿/, '').trim().split('\r\n');
    expect(lines[0]).toBe(
      [
        'columns.person',
        'csv.role',
        'columns.submitted',
        'columns.approved',
        'columns.declined',
        'columns.unfunded',
        'columns.approvalRate',
        'columns.approvedAmount',
        'columns.expectedCommission',
        'columns.messagesSent',
        'columns.callsMade',
        'busyBadge',
      ]
        .map((k) => `"AgentResults.${k}"`)
        .join(',')
    );
    // Formula cells are neutralised by buildCsv.
    expect(lines[1]).toBe(
      `"'=HYPERLINK(""x"")","Settings.roles.agent","2","1","1","0","50","1234.50","12.34","30","4",""`
    );
    expect(lines[2]).toMatch(/^"AgentResults\.total",""/);
  });
});
