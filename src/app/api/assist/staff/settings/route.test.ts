import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getCurrentAccount: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: mocks.getCurrentAccount,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { GET, PUT } from './route';

type DbError = { code: string; message: string } | null;

/** A PostgREST stand-in: the settings row read and the RPC, recorded. */
function fakeDb(opts: {
  row?: Record<string, unknown> | null;
  readError?: DbError;
  rpcData?: unknown;
  rpcError?: DbError;
}) {
  const reads: { table: string; cols: string; filters: unknown[][] }[] = [];
  const rpcs: { fn: string; args: unknown }[] = [];
  const db = {
    from(table: string) {
      const read = { table, cols: '', filters: [] as unknown[][] };
      reads.push(read);
      const b = {
        select(cols: string) {
          read.cols = cols;
          return b;
        },
        eq(col: string, v: unknown) {
          read.filters.push([col, v]);
          return b;
        },
        maybeSingle: async () => ({
          data: opts.readError ? null : (opts.row ?? null),
          error: opts.readError ?? null,
        }),
      };
      return b;
    },
    rpc: async (fn: string, args: unknown) => {
      rpcs.push({ fn, args });
      return {
        data: opts.rpcError ? null : opts.rpcData,
        error: opts.rpcError ?? null,
      };
    },
  };
  return { db, reads, rpcs };
}

let fake: ReturnType<typeof fakeDb>;
function as(
  role: string,
  opts: Parameters<typeof fakeDb>[0] = {},
  salesRestricted = false
) {
  fake = fakeDb(opts);
  mocks.getCurrentAccount.mockResolvedValue({
    supabase: fake.db,
    accountId: 'account-1',
    userId: 'user-1',
    role,
    salesRestricted,
  });
}

function put(body: unknown) {
  return PUT(
    new Request('http://localhost/api/assist/staff/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  mocks.getCurrentAccount.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('GET /api/assist/staff/settings', () => {
  it.each([
    ['owner', true, true],
    ['admin', true, true],
    ['team_leader', true, false],
    ['agent', true, false],
    ['viewer', false, false],
  ])(
    'answers %s with canUse %s and canToggle %s',
    async (role, canUse, canToggle) => {
      as(role, { row: { staff_assistant_enabled: true } });
      const res = await GET();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ enabled: true, canUse, canToggle });
    }
  );

  it('reads its own column of the active workspace, not the inbox switch', async () => {
    as('agent', { row: { staff_assistant_enabled: false, enabled: true } });
    expect((await (await GET()).json()).enabled).toBe(false);
    expect(fake.reads).toEqual([
      {
        table: 'inbox_assistant_settings',
        cols: 'staff_assistant_enabled',
        filters: [['account_id', 'account-1']],
      },
    ]);
  });

  it('is off when the workspace has no row', async () => {
    as('admin', { row: null });
    expect((await (await GET()).json()).enabled).toBe(false);
  });

  it('fails closed when the read fails', async () => {
    as('admin', {
      row: { staff_assistant_enabled: true },
      readError: { code: '57014', message: 'timeout' },
    });
    expect((await (await GET()).json()).enabled).toBe(false);
  });

  it('refuses use to an agent in a restricted sales department', async () => {
    as('agent', { row: { staff_assistant_enabled: true } }, true);
    expect(await (await GET()).json()).toEqual({
      enabled: true,
      canUse: false,
      canToggle: false,
    });
  });
});

describe('PUT /api/assist/staff/settings', () => {
  it('refuses an agent before any write', async () => {
    as('agent');
    const res = await put({ enabled: true });
    expect(res.status).toBe(403);
    expect(fake.rpcs).toEqual([]);
  });

  it('refuses a team leader', async () => {
    as('team_leader');
    expect((await put({ enabled: true })).status).toBe(403);
    expect(fake.rpcs).toEqual([]);
  });

  it.each([[{ enabled: 'yes' }], [{}], ['not json']])(
    'answers 400 for %j',
    async (body) => {
      as('admin');
      expect((await put(body)).status).toBe(400);
      expect(fake.rpcs).toEqual([]);
    }
  );

  it('sets the switch through staff_assistant_set_enabled for an admin', async () => {
    as('admin', { rpcData: { enabled: true, updated_at: 'now' } });
    const res = await put({ enabled: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true });
    expect(fake.rpcs).toEqual([
      { fn: 'staff_assistant_set_enabled', args: { p_enabled: true } },
    ]);
  });

  it('answers 403 when the database refuses (42501)', async () => {
    as('admin', { rpcError: { code: '42501', message: 'not allowed' } });
    expect((await put({ enabled: false })).status).toBe(403);
  });

  it('answers 500 on another database error', async () => {
    as('owner', { rpcError: { code: 'XX000', message: 'boom' } });
    expect((await put({ enabled: false })).status).toBe(500);
  });
});
