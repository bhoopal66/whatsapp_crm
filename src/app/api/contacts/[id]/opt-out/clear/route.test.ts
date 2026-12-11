// POST /api/contacts/[id]/opt-out/clear: owners and admins only; clears
// opted_out_at (and nothing else) where it is set, scoped by id and the
// caller's account, through the caller's own client; a contact not
// opted out answers 200 without a write; an unknown id is 404; the 076
// guard's 42501 is 403.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const m = vi.hoisted(() => ({
  role: 'admin' as string,
  /** Answers of the reads, in order. */
  reads: [] as { data: unknown; error: unknown }[],
  write: { data: null, error: null } as { data: unknown; error: unknown },
  updates: [] as Record<string, unknown>[],
  /** Filters per query: reads (select chains) and writes (update chains). */
  readFilters: [] as [string, unknown[]][],
  writeFilters: [] as [string, unknown[]][],
  readCount: 0,
  requireRole: vi.fn(),
  getCurrentAccount: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: m.requireRole,
  getCurrentAccount: m.getCurrentAccount,
}));

import { ForbiddenError } from '@/lib/auth/account';

import { POST } from './route';

const ID = '11111111-1111-4111-8111-111111111111';
const STAMP = '2026-12-05T06:00:00.000Z';

function db() {
  return {
    from(table: string) {
      expect(table).toBe('contacts');
      let writing = false;
      const b: Record<string, unknown> = {};
      for (const f of ['eq', 'not', 'select'])
        b[f] = (...args: unknown[]) => {
          if (f !== 'select')
            (writing ? m.writeFilters : m.readFilters).push([f, args]);
          return b;
        };
      Object.assign(b, {
        update: (row: Record<string, unknown>) => {
          writing = true;
          m.updates.push(row);
          return b;
        },
        maybeSingle: async () => {
          if (writing) return m.write;
          m.readCount++;
          return m.reads.shift() ?? { data: null, error: null };
        },
      });
      return b;
    },
  };
}

const ctx = () => ({
  supabase: db(),
  userId: 'u-me',
  accountId: 'acct-1',
  role: m.role,
});

const post = (id = ID, body: unknown = { expected_opted_out_at: STAMP }) =>
  POST(
    new Request(`http://x/api/contacts/${id}/opt-out/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.role = 'admin';
  m.reads = [{ data: { id: ID, opted_out_at: STAMP }, error: null }];
  m.write = { data: { id: ID, opted_out_at: null }, error: null };
  m.updates = [];
  m.readFilters = [];
  m.writeFilters = [];
  m.readCount = 0;
  // As the real requireRole: the caller's context, below `min` refused.
  m.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(m.role as AccountRole, min))
      throw new ForbiddenError(`This action requires the '${min}' role`);
    return ctx();
  });
  m.getCurrentAccount.mockImplementation(async () => ctx());
});

describe('POST /api/contacts/[id]/opt-out/clear', () => {
  it.each(['agent', 'team_leader', 'viewer'])(
    'refuses a %s with 403 and writes nothing',
    async (role) => {
      m.role = role;
      const res = await post();
      expect(res.status).toBe(403);
      expect((await res.json()).error).toEqual(expect.any(String));
      expect(m.updates).toEqual([]);
    }
  );

  it('clears a stamped contact: only opted_out_at, by id and account, where set', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(m.requireRole).toHaveBeenCalledWith('admin');
    expect(m.updates).toEqual([{ opted_out_at: null }]);
    // The write's own filters, not the read's.
    expect(m.writeFilters).toEqual(
      expect.arrayContaining([
        ['eq', ['id', ID]],
        ['eq', ['account_id', 'acct-1']],
        ['eq', ['opted_out_at', STAMP]],
        ['not', ['opted_out_at', 'is', null]],
      ])
    );
    expect(m.writeFilters).toHaveLength(4);
    expect(await res.json()).toEqual({
      contact: { id: ID, opted_out_at: null },
    });
  });

  it('lets an owner clear too', async () => {
    m.role = 'owner';
    expect((await post()).status).toBe(200);
    expect(m.updates).toHaveLength(1);
  });

  it('answers a contact that is not opted out with 200 and no write', async () => {
    m.reads = [{ data: { id: ID, opted_out_at: null }, error: null }];
    const res = await post();
    expect(res.status).toBe(200);
    expect(m.updates).toEqual([]);
    expect(await res.json()).toEqual({
      contact: { id: ID, opted_out_at: null },
    });
  });

  it('is 404 for a contact the caller cannot see, and for a malformed id', async () => {
    m.reads = [{ data: null, error: null }];
    expect((await post()).status).toBe(404);
    const bad = await post('not-a-uuid');
    expect(bad.status).toBe(404);
    expect(m.readCount).toBe(1); // the first request's read only
    expect(m.updates).toEqual([]);
  });

  it("answers the opt-out guard's 42501 with 403", async () => {
    m.write = { data: null, error: { code: '42501', message: 'denied' } };
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'Only a superadmin or admin can clear an opt-out',
    });
  });

  it('is 500 on any other write error', async () => {
    m.write = { data: null, error: { code: '57014', message: 'timeout' } };
    expect((await post()).status).toBe(500);
  });

  it('answers 200 when someone else cleared it meanwhile', async () => {
    m.reads.push({ data: { id: ID, opted_out_at: null }, error: null });
    m.write = { data: null, error: null };
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      contact: { id: ID, opted_out_at: null },
    });
  });

  it('is 404 for a malformed id without any read', async () => {
    m.readCount = 0;
    expect((await post('not-a-uuid')).status).toBe(404);
    expect(m.readCount).toBe(0);
    expect(m.updates).toEqual([]);
  });

  it.each([
    ['missing', {}],
    ['no body', ''],
    ['null', null],
    ['non-string', { expected_opted_out_at: 12345 }],
    ['empty', { expected_opted_out_at: '' }],
    ['unparseable', { expected_opted_out_at: 'yesterday-ish' }],
  ])(
    'answers 400 for a %s expected stamp, no read, no write',
    async (_n, b) => {
      const res = await post(ID, b);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toEqual(expect.any(String));
      expect(m.readCount).toBe(0);
      expect(m.updates).toEqual([]);
    }
  );

  it('answers 409 with no write when the stamp is a different instant', async () => {
    const res = await post(ID, {
      expected_opted_out_at: '2026-12-01T10:00:00.000Z',
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The opt-out changed. Reload and check again.',
    });
    expect(m.updates).toEqual([]);
  });

  it('clears when the expected stamp is the same instant in another format', async () => {
    m.reads = [
      {
        data: { id: ID, opted_out_at: '2026-12-01T10:00:00+00:00' },
        error: null,
      },
    ];
    const res = await post(ID, {
      expected_opted_out_at: '2026-12-01T10:00:00.000Z',
    });
    expect(res.status).toBe(200);
    expect(m.updates).toEqual([{ opted_out_at: null }]);
    // The write pins the stamp as the database returned it.
    expect(m.writeFilters).toContainEqual([
      'eq',
      ['opted_out_at', '2026-12-01T10:00:00+00:00'],
    ]);
  });

  it('answers 409 when the update finds no row and the contact is still stamped', async () => {
    m.reads.push({
      data: { id: ID, opted_out_at: '2026-12-05T09:00:00.000Z' },
      error: null,
    });
    m.write = { data: null, error: null };
    expect((await post()).status).toBe(409);
  });
});
