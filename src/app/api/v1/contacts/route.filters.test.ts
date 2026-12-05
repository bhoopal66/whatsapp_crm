// GET /api/v1/contacts: opted_out, lead_source and created_since reach
// the query; a bad filter is a 400 before any query.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  calls: [] as [string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { GET } from './route';

function db() {
  return {
    from() {
      const b: Record<string, unknown> = {};
      for (const f of [
        'eq',
        'is',
        'not',
        'gte',
        'or',
        'order',
        'limit',
        'select',
      ])
        b[f] = (...args: unknown[]) => {
          m.calls.push([f, args]);
          return b;
        };
      b.then = (r: (v: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(r);
      return b;
    },
  };
}

const get = (q = '') => GET(new Request(`http://x/api/v1/contacts${q}`));

beforeEach(() => {
  m.calls = [];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
});

describe('GET /api/v1/contacts filters', () => {
  it('filters opted-out contacts, lead source and creation time', async () => {
    expect(
      (
        await get(
          '?opted_out=true&lead_source=ad&created_since=2026-12-01T00:00:00Z'
        )
      ).status
    ).toBe(200);
    expect(m.calls).toContainEqual(['not', ['opted_out_at', 'is', null]]);
    expect(m.calls).toContainEqual(['eq', ['lead_source', 'ad']]);
    expect(m.calls).toContainEqual([
      'gte',
      ['created_at', '2026-12-01T00:00:00.000Z'],
    ]);
  });

  it('opted_out=false keeps only reachable contacts', async () => {
    await get('?opted_out=false');
    expect(m.calls).toContainEqual(['is', ['opted_out_at', null]]);
  });

  it('refuses a bad filter before any query', async () => {
    const res = await get('?lead_source=facebook');
    expect(res.status).toBe(400);
    expect(m.calls).toEqual([]);
  });
});
