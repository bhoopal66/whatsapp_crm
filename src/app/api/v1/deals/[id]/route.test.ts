// PATCH /api/v1/deals/{id}: needs deals:write; refuses a stale write
// (409) and a stage or owner the app would refuse for a person (400),
// writing nothing; a good change writes only the fields given.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  rows: {} as Record<string, unknown>,
  updates: [] as Record<string, unknown>[],
  written: [{ id: 'd' }] as unknown[],
  calls: [] as [string, string, unknown[]][],
  dealReads: 0,
  deleted: false,
  updateError: null as { code: string } | null,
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
      for (const f of ['eq', 'in', 'is'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      Object.assign(b, {
        select: chain,
        or: chain,
        update: (row: Record<string, unknown>) => {
          m.updates.push(row);
          return b;
        },
        maybeSingle: async () => {
          if (table === 'deals' && m.deleted && m.dealReads++ > 0)
            return { data: null, error: null };
          return { data: m.rows[table] ?? null, error: null };
        },
        then: (r: (v: unknown) => unknown) =>
          Promise.resolve(
            table === 'deals' && m.updates.length
              ? { data: m.written, error: m.updateError }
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
  m.calls = [];
  m.dealReads = 0;
  m.deleted = false;
  m.updateError = null;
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

  it('scopes the stage lookup to this workspace and the deal pipeline', async () => {
    await patch({ stage_id: STAGE });
    expect(m.calls).toContainEqual([
      'pipeline_stages',
      'eq',
      ['pipelines.account_id', 'acct'],
    ]);
    expect(m.calls).toContainEqual([
      'pipeline_stages',
      'eq',
      ['pipeline_id', 'p1'],
    ]);
  });

  it('looks the owner up among active staff of this workspace only', async () => {
    await patch({ owner: USER });
    expect(m.calls).toContainEqual(['profiles', 'eq', ['account_id', 'acct']]);
    expect(m.calls).toContainEqual([
      'profiles',
      'is',
      ['deactivated_at', null],
    ]);
    const roles = m.calls.find(
      (c) => c[0] === 'profiles' && c[1] === 'in'
    )?.[2][1] as string[];
    expect(roles).toContain('owner');
    expect(roles).toContain('agent');
    expect(roles).not.toContain('bank_guest');
  });

  it('guards the write with updated_at only when if_updated_at is sent', async () => {
    await patch({ status: 'won' });
    expect(m.calls).not.toContainEqual([
      'deals',
      'eq',
      ['updated_at', UPDATED],
    ]);
    m.calls = [];
    m.updates = [];
    await patch({ status: 'won', if_updated_at: UPDATED });
    expect(m.calls).toContainEqual(['deals', 'eq', ['updated_at', UPDATED]]);
  });

  it('pins a stage-only change to the pipeline it read, but not a move', async () => {
    await patch({ stage_id: STAGE });
    expect(
      m.calls.filter((c) => c[0] === 'deals' && c[2][0] === 'pipeline_id')
    ).toHaveLength(1);
    m.calls = [];
    m.updates = [];
    await patch({
      stage_id: STAGE,
      pipeline_id: '44444444-4444-4444-8444-444444444444',
    });
    expect(
      m.calls.filter((c) => c[0] === 'deals' && c[2][0] === 'pipeline_id')
    ).toHaveLength(0);
  });

  it('answers 409 for a lost race and 404 for a deal deleted meanwhile', async () => {
    m.written = [];
    expect((await patch({ stage_id: STAGE })).status).toBe(409);
    m.deleted = true;
    m.dealReads = 0;
    expect((await patch({ status: 'won' })).status).toBe(404);
  });

  it('answers 400, not 500, when the database refuses a number out of range', async () => {
    m.updateError = { code: '22003' };
    expect((await patch({ value: 5 })).status).toBe(400);
  });
});

describe('PATCH next step and loss reason (migration 458)', () => {
  it('refuses a loss reason on a deal that is not lost, writing nothing', async () => {
    const res = await patch({ lost_reason: 'price' });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(
      /need the deal to be lost/
    );
    expect(m.updates).toEqual([]);
  });

  it('takes a loss reason on a lost deal, and with status lost in the body', async () => {
    (m.rows.deals as Record<string, unknown>).status = 'lost';
    expect((await patch({ lost_reason: 'timing' })).status).toBe(200);
    (m.rows.deals as Record<string, unknown>).status = 'open';
    expect(
      (
        await patch({
          status: 'lost',
          lost_reason: 'price',
          lost_note: 'too dear',
        })
      ).status
    ).toBe(200);
    expect(m.updates).toEqual([
      { lost_reason: 'timing' },
      { status: 'lost', lost_reason: 'price', lost_note: 'too dear' },
    ]);
  });

  it('refuses a due date when the deal has no next step', async () => {
    const res = await patch({ next_step_due: '2026-12-31' });
    expect(res.status).toBe(400);
    expect(m.updates).toEqual([]);
    (m.rows.deals as Record<string, unknown>).next_step = 'Call Omar';
    expect((await patch({ next_step_due: '2026-12-31' })).status).toBe(200);
  });
});
