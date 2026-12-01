// PATCH /api/v1/deals/{id}: needs deals:write; refuses a stale write
// (409) and a stage or owner the app would refuse for a person (400),
// writing nothing; a good change writes only the fields given.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  rows: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  written: [{ id: 'd' }] as unknown[],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { PATCH } from './route';

const DEAL = '11111111-1111-4111-8111-111111111111';
const STAGE = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const UPDATED = '2026-11-30T10:00:00+00:00';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      const chain = () => b;
      Object.assign(b, {
        select: chain,
        eq: chain,
        in: chain,
        or: chain,
        update: (row: Record<string, unknown>) => {
          m.updates.push(row);
          return b;
        },
        maybeSingle: async () => ({ data: m.rows[table] ?? null, error: null }),
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve(
            table === 'deals' && m.updates.length
              ? { data: m.written, error: null }
              : { data: [], error: null }
          ).then(r),
      });
      return b;
    },
  };
}

const patch = (body: unknown) =>
  PATCH(
    new Request(`http://x/api/v1/deals/${DEAL}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: DEAL }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.updates = [];
  m.written = [{ id: DEAL }];
  m.requireApiKey.mockResolvedValue({ accountId: 'acct', supabase: db() });
  m.rows = {
    deals: {
      id: DEAL,
      title: 'Acme',
      value: 0,
      status: 'open',
      pipeline_id: 'p1',
      stage_id: null,
      assigned_to: null,
      user_id: USER,
      created_at: 'x',
      updated_at: UPDATED,
    },
    pipeline_stages: { id: STAGE },
    profiles: { id: 'prof-1' },
  };
});

describe('PATCH /api/v1/deals/{id}', () => {
  it('asks for deals:write and writes only the fields given', async () => {
    const res = await patch({ stage_id: STAGE, value: 45000, owner: USER });
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'deals:write'
    );
    expect(res.status).toBe(200);
    expect(m.updates).toEqual([
      { stage_id: STAGE, value: 45000, assigned_to: 'prof-1' },
    ]);
  });

  it('refuses a stale if_updated_at without writing', async () => {
    const res = await patch({
      status: 'won',
      if_updated_at: '2026-11-29T00:00:00Z',
    });
    expect(res.status).toBe(409);
    expect(m.updates).toEqual([]);
  });

  it('accepts the same instant written differently, and reports a race lost at write time', async () => {
    expect(
      (await patch({ status: 'won', if_updated_at: '2026-11-30T10:00:00Z' }))
        .status
    ).toBe(200);
    m.written = [];
    expect(
      (await patch({ status: 'won', if_updated_at: UPDATED })).status
    ).toBe(409);
  });

  it("refuses another pipeline's stage and a non-staff owner, writing nothing", async () => {
    m.rows.pipeline_stages = null;
    expect((await patch({ stage_id: STAGE })).status).toBe(400);
    m.rows.profiles = null;
    expect((await patch({ owner: USER })).status).toBe(400);
    expect(m.updates).toEqual([]);
  });

  it('answers 404 for a deal outside the workspace', async () => {
    m.rows.deals = null;
    expect((await patch({ status: 'won' })).status).toBe(404);
  });
});
