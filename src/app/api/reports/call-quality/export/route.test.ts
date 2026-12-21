import { beforeEach, describe, expect, it, vi } from 'vitest';

// The CSV export takes the same parameters and the same owner/admin gate
// as /api/reports/call-quality, and answers through lib/csv/build.ts.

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
  new Request(`http://localhost/api/reports/call-quality/export${q}`);

describe('GET /api/reports/call-quality/export', () => {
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
                    transcribed: 5,
                    analysed: 4,
                    scored: 3,
                    avg_score: '5.0',
                    low: 2,
                    mid: 1,
                    high: 0,
                    positive: 1,
                    neutral: 1,
                    negative: 2,
                    mixed: 0,
                    engaged: 1,
                    prev_scored: 2,
                    prev_avg_score: '6.0',
                  },
                ],
                totals: { analysed: 4, scored: 3, avg_score: '5.0' },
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

  it('answers 503 when the database lacks 459', async () => {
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
      /^attachment; filename="call-quality-7d-\d{4}-\d{2}-\d{2}\.csv"$/
    );
    const lines = (await res.text())
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      [
        'columns.person',
        'csv.role',
        'columns.transcribed',
        'columns.analysed',
        'csv.scored',
        'columns.avgScore',
        'csv.prevAvgScore',
        'columns.trend',
        'csv.low',
        'csv.mid',
        'csv.high',
        'mood.positive',
        'mood.neutral',
        'mood.negative',
        'mood.mixed',
        'columns.engaged',
        'coachingBadge',
      ]
        .map((k) => `"CallQuality.${k}"`)
        .join(',')
    );
    // Formula cells are neutralised by buildCsv; 5.0 over 3 calls needs coaching.
    expect(lines[1]).toBe(
      `"'=HYPERLINK(""x"")","Settings.roles.agent","5","4","3","5","6","-1","2","1","0","1","1","2","0","1","CallQuality.csv.yes"`
    );
    expect(lines[2]).toMatch(/^"CallQuality\.total",""/);
  });
});
