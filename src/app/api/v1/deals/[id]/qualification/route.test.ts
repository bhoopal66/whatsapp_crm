// /api/v1/deals/{id}/qualification: the workspace check before any
// write, and set vs clear.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  deal: { id: 'd' } as unknown,
  stored: [] as unknown[],
  calls: [] as [string, string, unknown[]][],
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: async () => ({
    accountId: 'acct-1',
    keyId: 'key-1',
    scopes: ['deals:read', 'deals:write'],
    supabase: {
      from(table: string) {
        const b: Record<string, unknown> = {};
        for (const f of ['select', 'eq', 'in', 'or', 'upsert', 'delete'])
          b[f] = (...args: unknown[]) => {
            m.calls.push([table, f, args]);
            return b;
          };
        b.maybeSingle = async () => ({ data: m.deal, error: null });
        b.then = (r: (v: unknown) => unknown) =>
          Promise.resolve({
            data: table === 'deal_qualification' ? m.stored : [],
            error: null,
          }).then(r);
        return b;
      },
    },
  }),
}));

import { GET, PATCH } from './route';

const D = '11111111-1111-4111-8111-111111111111';
const params = (id = D) => ({ params: Promise.resolve({ id }) });
const patch = (body: unknown, id = D) =>
  PATCH(
    new Request('http://x', { method: 'PATCH', body: JSON.stringify(body) }),
    params(id)
  );
const writes = () =>
  m.calls.filter(
    ([t, f]) => t === 'deal_qualification' && (f === 'upsert' || f === 'delete')
  );

beforeEach(() => {
  m.deal = { id: D };
  m.stored = [];
  m.calls = [];
});

describe('/api/v1/deals/{id}/qualification', () => {
  it('upserts the set criteria and deletes the cleared ones, in this workspace', async () => {
    const res = await patch({ budget: { status: 'yes' }, need: null });
    expect(res.status).toBe(200);
    const [up, del] = writes();
    expect(up[2][0]).toEqual([
      {
        deal_id: D,
        account_id: 'acct-1',
        criterion: 'budget',
        status: 'yes',
        note: null,
      },
    ]);
    expect(del[1]).toBe('delete');
    expect(
      m.calls.some(
        ([t, f, a]) =>
          t === 'deal_qualification' &&
          f === 'in' &&
          JSON.stringify(a) === JSON.stringify(['criterion', ['need']])
      )
    ).toBe(true);
    expect((await res.json()).data).toHaveLength(6);
  });
  it('reads the deal and every write in this workspace only', async () => {
    await patch({ budget: { status: 'yes' }, need: null });
    const eqs = (t: string) =>
      m.calls.filter(
        ([tt, f, a]) =>
          tt === t && f === 'eq' && a[0] === 'account_id' && a[1] === 'acct-1'
      ).length;
    expect(eqs('deals')).toBeGreaterThan(0);
    // The clear (delete) and the read back are pinned to the account.
    expect(eqs('deal_qualification')).toBeGreaterThanOrEqual(2);
  });
  it('keeps the stored note when the body leaves it out', async () => {
    m.stored = [{ criterion: 'budget', note: 'Salary AED 25k' }];
    await patch({ budget: { status: 'yes' } });
    const up = m.calls.find(
      ([t, f]) => t === 'deal_qualification' && f === 'upsert'
    );
    expect((up?.[2][0] as { note: string }[])[0].note).toBe('Salary AED 25k');
  });
  it('answers 404 for a deal of another workspace, before any write', async () => {
    m.deal = null;
    expect((await patch({ budget: { status: 'yes' } })).status).toBe(404);
    expect((await GET(new Request('http://x'), params())).status).toBe(404);
    expect((await patch({ budget: { status: 'yes' } }, 'nope')).status).toBe(
      404
    );
    expect(writes()).toEqual([]);
  });
  it('refuses a bad body before any read', async () => {
    expect((await patch({ budget: { status: 'maybe' } })).status).toBe(400);
    expect(m.calls).toEqual([]);
  });
});
