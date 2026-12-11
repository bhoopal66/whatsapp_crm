// GET /api/v1/broadcasts: either broadcast scope reads; filters reach
// the query; keyset pagination; a bad filter is a 400 before any read.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  scopes: [] as string[],
  calls: [] as [string, string, unknown[]][],
  rows: [] as Record<string, unknown>[],
  error: null as unknown,
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: m.scopes,
    supabase: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const f of ['select', 'eq', 'gte', 'order', 'limit', 'or'])
          b[f] = (...args: unknown[]) => {
            m.calls.push([table, f, args]);
            return b;
          };
        b.then = (r: (v: unknown) => unknown) =>
          Promise.resolve({ data: m.rows, error: m.error }).then(r);
        return b;
      },
    },
  }),
}));

import { GET } from './route';

const has = (f: string, args: unknown[]) =>
  m.calls.some(
    ([t, ff, a]) =>
      t === 'broadcasts' &&
      ff === f &&
      JSON.stringify(a) === JSON.stringify(args)
  );
const list = (qs = '') => GET(new Request(`http://x/api/v1/broadcasts${qs}`));

beforeEach(() => {
  m.scopes = ['broadcasts:read'];
  m.calls = [];
  m.rows = [];
  m.error = null;
});

describe('GET /api/v1/broadcasts', () => {
  it.each([['broadcasts:read'], ['broadcasts:send']])(
    'lists with %s, this account only, newest first',
    async (scope) => {
      m.scopes = [scope];
      m.rows = [
        { id: 'b1', created_at: '2026-12-10T00:00:00Z', sent_count: 3 },
      ];
      const res = await list();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual(m.rows);
      expect(body.meta.next_cursor).toBeNull();
      expect(has('eq', ['account_id', 'acct-1'])).toBe(true);
      expect(has('order', ['created_at', { ascending: false }])).toBe(true);
    }
  );

  it('refuses a key with neither scope', async () => {
    m.scopes = ['messages:send'];
    const res = await list();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('forbidden');
    expect(m.calls).toHaveLength(0);
  });

  it('applies status and since', async () => {
    const res = await list('?status=sent&since=2026-12-01T00:00:00Z');
    expect(res.status).toBe(200);
    expect(has('eq', ['status', 'sent'])).toBe(true);
    expect(has('gte', ['created_at', '2026-12-01T00:00:00.000Z'])).toBe(true);
  });

  it('refuses a bad filter before reading', async () => {
    const res = await list('?status=done');
    expect(res.status).toBe(400);
    expect(m.calls).toHaveLength(0);
  });

  it('pages with a cursor when there is more', async () => {
    m.rows = [
      { id: 'b3', created_at: '2026-12-10T00:00:03Z' },
      { id: 'b2', created_at: '2026-12-10T00:00:02Z' },
    ];
    const body = await (await list('?limit=1')).json();
    expect(body.data).toHaveLength(1);
    expect(typeof body.meta.next_cursor).toBe('string');
    expect(has('limit', [2])).toBe(true);
  });

  it('answers 500, without detail, to a failed read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.error = { code: '57014', message: 'secret detail' };
    const res = await list();
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
  });
});
