import { beforeEach, describe, expect, it, vi } from 'vitest';

// Allocation (migration 071): `member_ids` and `team_ids` go to ONE
// set_channel_access call, each replacing only its own list (an absent
// one is NULL, left alone), so a refusal changes neither. A bad team id
// is refused before anything is written, and the RPC's own refusals map
// onto the route's status codes by SQLSTATE and hint.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  adminUpdates: [] as Array<{ patch: unknown; eqs: unknown[][] }>,
}));

// The numbers are written with the service role only (322).
vi.mock('@/lib/whatsapp/personal-numbers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  personalNumbersAdmin: () => ({
    from: () => ({
      update: (patch: unknown) => {
        const call = { patch, eqs: [] as unknown[][] };
        mocks.adminUpdates.push(call);
        const b: Record<string, unknown> = {
          eq: (...args: unknown[]) => {
            call.eqs.push(args);
            return b;
          },
          select: async () => ({ data: [{ id: 'cfg-1' }], error: null }),
        };
        return b;
      },
    }),
  }),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { PATCH } from './route';

type Result = { data?: unknown; error?: unknown };

const neqCalls: unknown[][] = [];

function query(result: Result) {
  const builder: Record<string, unknown> = {};
  for (const m of ['select', 'eq']) {
    builder[m] = () => builder;
  }
  builder.neq = (...args: unknown[]) => {
    neqCalls.push(args);
    return builder;
  };
  builder.maybeSingle = () =>
    Promise.resolve({ data: null, error: null, ...result });
  builder.then = (resolve: (r: Result) => unknown) =>
    Promise.resolve({ data: null, error: null, ...result }).then(resolve);
  return builder;
}

function ctx(tables: Record<string, Result> = {}) {
  const all: Record<string, Result> = {
    whatsapp_config: { data: { id: 'cfg-1' } },
    profiles: {
      data: [
        { user_id: 'ana', account_role: 'agent' },
        { user_id: 'bo', account_role: 'agent' },
        { user_id: 'gus', account_role: 'bank_guest' },
      ],
    },
    teams: { data: [{ id: 'team-a' }, { id: 'team-b' }] },
    ...tables,
  };
  return {
    supabase: {
      from: (table: string) => query(all[table] ?? { data: [] }),
      rpc: mocks.rpc,
    },
    accountId: 'account-1',
    userId: 'user-1',
    role: 'admin',
  };
}

function request(body: unknown): Request {
  return { json: async () => body } as unknown as Request;
}

const params = { params: Promise.resolve({ id: 'cfg-1' }) };

describe('PATCH /api/whatsapp/channels/[id] { team_ids }', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    neqCalls.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.requireRole.mockResolvedValue(ctx());
    mocks.rpc.mockResolvedValue({ error: null });
  });

  it('saves the people and the teams in one call', async () => {
    const res = await PATCH(
      request({ member_ids: ['ana'], team_ids: ['team-a', 'team-a'] }),
      params
    );
    expect(res.status).toBe(200);
    // The roster is filtered on its rows, not in the query: a database
    // without migration 082 rejects the `bank_guest` literal.
    expect(neqCalls).toEqual([]);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith('set_channel_access', {
      p_config_id: 'cfg-1',
      p_user_ids: ['ana'],
      p_team_ids: ['team-a'],
    });
  });

  it("refuses a bank guest as a number's user", async () => {
    // Only staff can be put on a number: the roster the ids are checked
    // against leaves bank guests out.
    const res = await PATCH(request({ member_ids: ['ana', 'gus'] }), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'User gus is not a member of this account',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('an empty team list takes every team off the number', async () => {
    const res = await PATCH(request({ team_ids: [] }), params);
    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith('set_channel_access', {
      p_config_id: 'cfg-1',
      p_user_ids: null,
      p_team_ids: [],
    });
  });

  it('leaves the teams alone when team_ids is absent', async () => {
    await PATCH(request({ member_ids: ['bo'] }), params);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith('set_channel_access', {
      p_config_id: 'cfg-1',
      p_user_ids: ['bo'],
      p_team_ids: null,
    });
  });

  it('does not touch access when neither list is sent', async () => {
    const res = await PATCH(request({ label: 'Sales' }), params);
    expect(res.status).toBe(200);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects a team_ids that is not a list of ids', async () => {
    const res = await PATCH(request({ team_ids: 'team-a' }), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'team_ids must be an array of ids',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("refuses another account's team before writing anything", async () => {
    const res = await PATCH(
      request({ member_ids: ['ana'], team_ids: ['team-x'] }),
      params
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Every team allocated must belong to this account',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('sends the lists the screen showed, and answers 409 when they differ (314)', async () => {
    mocks.rpc.mockResolvedValueOnce({
      error: { code: '22023', hint: 'access_changed', message: 'x' },
    });
    const res = await PATCH(
      request({
        member_ids: ['ana'],
        team_ids: [],
        expected_member_ids: ['bo'],
        expected_team_ids: ['team-a'],
      }),
      params
    );
    expect(mocks.rpc).toHaveBeenCalledWith('set_channel_access', {
      p_config_id: 'cfg-1',
      p_user_ids: ['ana'],
      p_team_ids: [],
      p_expected_user_ids: ['bo'],
      p_expected_team_ids: ['team-a'],
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('access_changed');
  });

  it('maps the RPC refusals by code and hint', async () => {
    const cases: Array<[string, string | undefined, number, string]> = [
      ['P0002', undefined, 404, 'WhatsApp number not found'],
      [
        '22023',
        'member_not_in_account',
        400,
        'Everyone allocated must be a member of this account',
      ],
      [
        '22023',
        'team_not_in_account',
        400,
        'Every team allocated must belong to this account',
      ],
      ['22023', undefined, 400, 'Failed to update who works this number'],
      ['XX000', undefined, 500, 'Failed to update who works this number'],
    ];
    for (const [code, hint, status, error] of cases) {
      mocks.rpc.mockResolvedValueOnce({ error: { code, hint, message: 'x' } });
      const res = await PATCH(
        request({ member_ids: ['ana'], team_ids: ['team-a'] }),
        params
      );
      expect(res.status, `${code}/${hint}`).toBe(status);
      expect(await res.json()).toEqual({ error });
    }
  });
});

describe('PATCH /api/whatsapp/channels/[id] — personal numbers (190)', () => {
  const refused = {
    code: '22023',
    hint: 'PERSONAL_NUMBER',
    message: 'a personal number cannot be shared',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.requireRole.mockResolvedValue(ctx());
  });

  it('answers 409, not the generic 400, when allocation names a personal number', async () => {
    mocks.rpc.mockResolvedValue({ error: refused });
    const res = await PATCH(request({ member_ids: ['ana'] }), params);
    expect(res.status).toBe(409);
  });

  it('answers 409 when making a personal number the default', async () => {
    mocks.rpc.mockResolvedValue({ error: refused });
    const res = await PATCH(request({ is_primary: true }), params);
    expect(res.status).toBe(409);
    expect(mocks.rpc).toHaveBeenCalledWith('set_primary_channel', {
      p_config_id: 'cfg-1',
    });
  });

  it.each([
    ['ends the sharing when one number is made the default', null, 200],
    // Without 466 nothing was shared.
    [
      'also before 466',
      {
        code: 'PGRST204',
        message:
          "Could not find the 'share_new_chats' column of 'accounts' in the schema cache",
      },
      200,
    ],
    ['says so when it could not', { message: 'timeout' }, 500],
  ])('%s (466)', async (_name, error, status) => {
    const updates: unknown[] = [];
    const c = ctx();
    const { from } = c.supabase;
    mocks.requireRole.mockResolvedValue({
      ...c,
      supabase: {
        ...c.supabase,
        from: (table: string) => ({
          ...from(table),
          update: (patch: unknown) => ({
            eq: async (column: string, value: string) => {
              updates.push([table, patch, column, value]);
              return { error };
            },
          }),
        }),
      },
    });
    mocks.rpc.mockResolvedValue({ error: null });
    const res = await PATCH(request({ is_primary: true }), params);
    expect(res.status).toBe(status);
    expect(updates).toEqual([
      ['accounts', { share_new_chats: false }, 'id', 'account-1'],
    ]);
    if (status === 500) {
      expect((await res.json()).error).toMatch(/still shared/);
    }
  });
});

describe('PATCH /api/whatsapp/channels/[id] { label, note, mirror_inbound_media }', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adminUpdates.length = 0;
  });

  it('writes through the service role, in the active workspace only', async () => {
    mocks.requireRole.mockResolvedValue(ctx());
    const res = await PATCH(request({ mirror_inbound_media: false }), params);
    expect(res.status).toBe(200);
    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(mocks.adminUpdates[0].patch).toMatchObject({
      mirror_inbound_media: false,
    });
    expect(mocks.adminUpdates[0].eqs).toEqual([
      ['id', 'cfg-1'],
      ['account_id', 'account-1'],
    ]);
  });

  it('writes the note and nothing else, and takes it off', async () => {
    mocks.requireRole.mockResolvedValue(ctx());
    for (const note of [' Phone 3,  blue case ', '  ', null]) {
      expect((await PATCH(request({ note }), params)).status).toBe(200);
    }
    const saved = mocks.adminUpdates.map((u) => u.patch);
    const at = { updated_at: expect.any(String) };
    expect(saved).toEqual([
      { note: 'Phone 3, blue case', ...at },
      { note: null, ...at },
      { note: null, ...at },
    ]);
    expect(mocks.adminUpdates[0].eqs).toEqual([
      ['id', 'cfg-1'],
      ['account_id', 'account-1'],
    ]);
  });

  it('refuses a note that is too long before anything is written', async () => {
    mocks.requireRole.mockResolvedValue(ctx());
    const body = { label: 'Sales', note: 'x'.repeat(201) };
    expect((await PATCH(request(body), params)).status).toBe(400);
    expect(mocks.adminUpdates).toHaveLength(0);
  });

  it("leaves a colleague's personal number to them and the owner", async () => {
    const personal = {
      whatsapp_config: {
        data: { id: 'cfg-1', is_personal: true, user_id: 'ana' },
      },
    };
    mocks.requireRole.mockResolvedValue(ctx(personal));
    const refused = await PATCH(request({ label: 'Mine' }), params);
    expect(refused.status).toBe(403);
    expect(mocks.adminUpdates).toHaveLength(0);

    mocks.requireRole.mockResolvedValue({ ...ctx(personal), role: 'owner' });
    expect((await PATCH(request({ label: 'Mine' }), params)).status).toBe(200);
    mocks.requireRole.mockResolvedValue({ ...ctx(personal), userId: 'ana' });
    expect((await PATCH(request({ label: 'Mine' }), params)).status).toBe(200);
  });

  it('answers 404 for a number of another workspace', async () => {
    mocks.requireRole.mockResolvedValue(
      ctx({ whatsapp_config: { data: null } })
    );
    expect((await PATCH(request({ label: 'x' }), params)).status).toBe(404);
    expect(mocks.adminUpdates).toHaveLength(0);
  });
});
