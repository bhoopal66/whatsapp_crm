import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  ctx: {} as Record<string, unknown>,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/auth/account')>();
  const { hasMinRole } = await import('@/lib/auth/roles');
  return {
    ...real,
    requireRole: async (min: Parameters<typeof real.requireRole>[0]) => {
      if (!hasMinRole(m.ctx.role as typeof min, min))
        throw new real.ForbiddenError('Insufficient role');
      return m.ctx;
    },
  };
});

import { GET, PUT } from './route';

type Res = { data?: unknown; error?: { code?: string } | null };
type Op = {
  table: string;
  op: string;
  args: unknown[];
  eq: [string, unknown][];
};

/** A supabase-js stand-in: every chain is recorded and answered per table and op. */
function fakeClient(answers: Record<string, (op: Op) => Res>) {
  const ops: Op[] = [];
  const client = {
    from(table: string) {
      const op: Op = { table, op: 'select', args: [], eq: [] };
      const b = {
        select: () => b,
        order: () => b,
        limit: () => b,
        eq: (k: string, v: unknown) => (op.eq.push([k, v]), b),
        delete: () => ((op.op = 'delete'), b),
        upsert: (...args: unknown[]) => (
          (op.op = 'upsert'),
          (op.args = args),
          b
        ),
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
          ops.push(op);
          const h = answers[`${table}.${op.op}`] ?? answers[table];
          const r = h ? h(op) : { data: [] };
          return Promise.resolve({
            data: r.data ?? null,
            error: r.error ?? null,
          }).then(ok, ko);
        },
      };
      return b;
    },
  };
  return { client, ops };
}

let db: ReturnType<typeof fakeClient>;
let answers: Record<string, (op: Op) => Res>;
const as = (role: string) => {
  db = fakeClient(answers);
  m.ctx = { userId: 'u-1', accountId: 'acct-1', role, supabase: db.client };
};
const put = (body: unknown) =>
  PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  answers = {
    case_banks: () => ({
      data: [
        { code: 'ADCB', name: 'ADCB' },
        { code: 'ENBD', name: 'Emirates NBD' },
      ],
    }),
    case_bank_commission: () => ({
      data: [{ bank_code: 'ENBD', rate_percent: 1.25 }],
    }),
  };
  as('admin');
});

describe('GET /api/cases/config/banks/commission', () => {
  it('lists every bank with its rate, null when unset', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rates: [
        { code: 'ADCB', ratePercent: null },
        { code: 'ENBD', ratePercent: '1.25' },
      ],
    });
    for (const op of db.ops)
      expect(op.eq).toContainEqual(['account_id', 'acct-1']);
  });

  it('refuses below admin without reading anything', async () => {
    for (const role of ['team_leader', 'agent', 'viewer']) {
      as(role);
      const res = await GET();
      expect(res.status).toBe(403);
      expect(db.ops).toEqual([]);
    }
  });

  it('answers 503 without migration 411', async () => {
    for (const code of ['42P01', 'PGRST205']) {
      answers.case_bank_commission = () => ({ error: { code } });
      as('owner');
      const res = await GET();
      expect(res.status).toBe(503);
      expect((await res.json()).error).toMatch(/411/);
    }
  });

  it('answers 500 for another read failure', async () => {
    answers.case_bank_commission = () => ({ error: { code: 'XX000' } });
    as('admin');
    expect((await GET()).status).toBe(500);
  });
});

describe('PUT /api/cases/config/banks/commission', () => {
  it('upserts a rate for a bank of the active account', async () => {
    const res = await put({ code: 'ADCB', ratePercent: 2.125 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      rate: { code: 'ADCB', ratePercent: '2.125' },
    });
    const write = db.ops.find((o) => o.op === 'upsert');
    expect(write?.args[0]).toEqual({
      account_id: 'acct-1',
      bank_code: 'ADCB',
      rate_percent: 2.125,
    });
  });

  it('deletes the row for null', async () => {
    const res = await put({ code: 'ENBD', ratePercent: null });
    expect(res.status).toBe(200);
    const del = db.ops.find((o) => o.op === 'delete');
    expect(del?.eq).toEqual([
      ['account_id', 'acct-1'],
      ['bank_code', 'ENBD'],
    ]);
  });

  it('refuses below admin without writing', async () => {
    as('team_leader');
    const res = await put({ code: 'ADCB', ratePercent: 1 });
    expect(res.status).toBe(403);
    expect(db.ops).toEqual([]);
  });

  it('answers 400 for a bad code or rate, before any read', async () => {
    for (const body of [
      { code: 'adcb', ratePercent: 1 },
      { code: 'ADCB', ratePercent: 101 },
      { code: 'ADCB', ratePercent: 1.2345 },
      { code: 'ADCB', ratePercent: '1.5' },
      { code: 'ADCB' },
    ]) {
      as('admin');
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(typeof (await res.json()).error).toBe('string');
      expect(db.ops).toEqual([]);
    }
  });

  it('answers 404 for a bank the account does not have', async () => {
    answers.case_banks = () => ({ data: [] });
    as('admin');
    const res = await put({ code: 'NOPE', ratePercent: 1 });
    expect(res.status).toBe(404);
    expect(db.ops.some((o) => o.op !== 'select')).toBe(false);
  });

  it('answers 503 when the write meets no table', async () => {
    answers['case_bank_commission.upsert'] = () => ({
      error: { code: 'PGRST205' },
    });
    as('admin');
    expect((await put({ code: 'ADCB', ratePercent: 1 })).status).toBe(503);
  });
});
