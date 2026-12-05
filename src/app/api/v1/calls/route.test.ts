// GET /api/v1/calls: needs calls:read; only this account's customer
// calls that are not erased; filters reach the query; a bad filter is
// 400 before any query; no call note is ever selected.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  rows: [] as Record<string, unknown>[],
  calls: [] as [string, string, unknown[]][],
  selects: [] as string[],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET } from './route';

const U = '33333333-3333-4333-8333-333333333333';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of [
        'eq',
        'neq',
        'is',
        'in',
        'not',
        'gte',
        'lt',
        'or',
        'order',
        'limit',
      ])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      Object.assign(b, {
        select: (cols: string) => {
          m.selects.push(`${table}:${cols}`);
          return b;
        },
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve({
            data: table === 'calls' ? m.rows : [],
            error: null,
          }).then(r),
      });
      return b;
    },
  };
}

const get = (q = '') => GET(new Request(`http://x/api/v1/calls${q}`));

beforeEach(() => {
  vi.clearAllMocks();
  m.calls = [];
  m.selects = [];
  m.rows = [
    {
      id: 'c1',
      direction: 'inbound',
      status: 'no_answer',
      user_id: null,
      started_at: '2026-12-05T08:00:00+00:00',
      created_at: '2026-12-05T08:00:00+00:00',
      recording_state: 'none',
    },
  ];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('GET /api/v1/calls', () => {
  it('lists this account’s customer calls that are not erased', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'calls:read'
    );
    expect(m.calls).toContainEqual(['calls', 'eq', ['account_id', 'acct']]);
    expect(m.calls).toContainEqual(['calls', 'neq', ['direction', 'internal']]);
    expect(m.calls).toContainEqual(['calls', 'is', ['erased_at', null]]);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({ id: 'c1', missed: true });
  });

  it('never selects the call note', async () => {
    await get();
    const cols = m.selects.find((s) => s.startsWith('calls:'))!;
    expect(cols.split(/[:,]\s*/)).not.toContain('notes');
  });

  it('passes the filters to the query', async () => {
    await get(`?agent=${U}&missed=true&since=2026-12-01T00:00:00Z`);
    expect(m.calls).toContainEqual(['calls', 'eq', ['user_id', U]]);
    expect(m.calls).toContainEqual(['calls', 'eq', ['direction', 'inbound']]);
    expect(m.calls).toContainEqual([
      'calls',
      'in',
      ['status', ['no_answer', 'busy', 'voicemail', 'abandoned']],
    ]);
    expect(m.calls).toContainEqual([
      'calls',
      'gte',
      ['started_at', '2026-12-01T00:00:00.000Z'],
    ]);
  });

  it('refuses a bad filter before any query', async () => {
    const res = await get('?direction=internal');
    expect(res.status).toBe(400);
    expect(m.calls).toEqual([]);
  });
});
