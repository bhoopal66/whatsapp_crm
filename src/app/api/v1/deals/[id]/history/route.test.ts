// GET /api/v1/deals/{id}/history: 404 for a deal outside the workspace,
// the history read for this deal and account only, oldest first.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  deal: null as unknown,
  rows: [] as Record<string, unknown>[],
  error: null as unknown,
  calls: [] as [string, string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: ['deals:read'],
    supabase: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const f of ['select', 'eq', 'in', 'or', 'order', 'limit'])
          b[f] = (...args: unknown[]) => {
            m.calls.push([table, f, args]);
            return b;
          };
        b.maybeSingle = async () => ({ data: m.deal, error: null });
        b.then = (r: (v: unknown) => unknown) =>
          Promise.resolve(
            table === 'deal_history'
              ? { data: m.rows, error: m.error }
              : { data: [], error: null }
          ).then(r);
        return b;
      },
    },
  }),
}));

import { GET } from './route';

const ID = '44444444-4444-4444-8444-444444444444';
const get = (id = ID) =>
  GET(new Request(`http://x/api/v1/deals/${id}/history`), {
    params: Promise.resolve({ id }),
  });
const has = (t: string, f: string, args: unknown[]) =>
  m.calls.some(
    ([tt, ff, a]) =>
      tt === t && ff === f && JSON.stringify(a) === JSON.stringify(args)
  );

beforeEach(() => {
  m.deal = {
    id: ID,
    title: 'D',
    status: 'open',
    pipeline_id: 'p',
    created_at: 'x',
    updated_at: 'x',
  };
  m.rows = [];
  m.error = null;
  m.calls = [];
});

describe('GET /api/v1/deals/{id}/history', () => {
  it('answers 404 for a malformed id, before any read', async () => {
    expect((await get('nope')).status).toBe(404);
    expect(m.calls).toHaveLength(0);
  });

  it('answers 404 for a deal outside the workspace', async () => {
    m.deal = null;
    expect((await get()).status).toBe(404);
    expect(m.calls.some(([t]) => t === 'deal_history')).toBe(false);
  });

  it('reads this deal and account only, oldest first', async () => {
    m.rows = [
      {
        field: 'status',
        from_value: 'open',
        to_value: 'lost',
        changed_by: null,
        changed_at: 't',
      },
    ];
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([
      {
        field: 'status',
        from: 'open',
        to: 'lost',
        changed_at: 't',
        changed_by: null,
      },
    ]);
    expect(has('deal_history', 'eq', ['deal_id', ID])).toBe(true);
    expect(has('deal_history', 'eq', ['account_id', 'acct-1'])).toBe(true);
    expect(
      has('deal_history', 'order', ['changed_at', { ascending: true }])
    ).toBe(true);
  });

  it('answers 500, without detail, to a failed read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.error = { code: '57014', message: 'secret detail' };
    const res = await get();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
