import { beforeEach, describe, expect, it, vi } from 'vitest';

// Migration 190 refuses a personal number as the default or a route
// target (SQLSTATE 22023, HINT PERSONAL_NUMBER); the route turns that
// into a 409 the admin can read instead of a bare 500.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  upsert: vi.fn(),
  clear: vi.fn(),
  share: vi.fn(),
  /** The answer of `wa_number_load`, or a failure. */
  load: vi.fn(),
  channels: vi.fn(),
  /** The rows of `ai_configs`. */
  ai: vi.fn(),
  /** Every write, in order. */
  writes: [] as string[],
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('@/lib/whatsapp/channels', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadChannels: mocks.channels,
}));

import { GET, PUT } from './route';

const refused = {
  code: '22023',
  hint: 'PERSONAL_NUMBER',
  message: 'a personal number cannot be a route',
};

function request(body: unknown): Request {
  return { json: async () => body } as unknown as Request;
}

function useDb() {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.writes.length = 0;
  mocks.rpc.mockResolvedValue({ error: null });
  mocks.upsert.mockResolvedValue({ error: null });
  mocks.clear.mockResolvedValue({ error: null });
  mocks.share.mockResolvedValue({ error: null });
  mocks.load.mockResolvedValue({ data: { on: false, numbers: [] } });
  mocks.channels.mockResolvedValue([
    { id: 'cfg-1', isPersonal: false },
    { id: 'cfg-personal', isPersonal: true },
  ]);
  mocks.requireRole.mockResolvedValue({
    accountId: 'account-1',
    supabase: {
      rpc: (name: string, args: unknown) => {
        if (name === 'wa_number_load') return mocks.load(args);
        mocks.writes.push('primary');
        return mocks.rpc(name, args);
      },
      from: (table: string) => ({
        select: () => ({
          eq: async () => ({
            data: table === 'ai_configs' ? mocks.ai() : [],
            error: null,
          }),
        }),
        update: (patch: unknown) => ({
          eq: (_column: string, account: string) => {
            mocks.writes.push('share');
            return mocks.share(patch, account);
          },
        }),
        upsert: (...args: unknown[]) => {
          mocks.writes.push('set');
          return mocks.upsert(...args);
        },
        delete: () => ({
          eq: () => ({
            in: (...args: unknown[]) => {
              mocks.writes.push('clear');
              return mocks.clear(...args);
            },
          }),
        }),
      }),
    },
  });
}

describe('PUT /api/whatsapp/routes — personal numbers (190)', () => {
  beforeEach(useDb);

  it('answers 409 when set_primary_channel refuses a personal number', async () => {
    mocks.rpc.mockResolvedValue({ error: refused });
    const res = await PUT(request({ primary_config_id: 'cfg-1' }));
    expect(res.status).toBe(409);
  });

  it('answers 409 when the routes upsert refuses a personal number', async () => {
    mocks.upsert.mockResolvedValue({ error: refused });
    const res = await PUT(request({ routes: { broadcast: 'cfg-1' } }));
    expect(res.status).toBe(409);
  });
});

describe('PUT /api/whatsapp/routes — nothing is half-saved', () => {
  beforeEach(useDb);

  it.each([
    ['an unknown surface', { nope: 'cfg-1' }, 400],
    ['a number that is gone', { broadcast: 'cfg-dead' }, 400],
    ['a personal number', { broadcast: 'cfg-personal' }, 409],
  ])('writes nothing when the body names %s', async (_n, routes, status) => {
    const res = await PUT(
      request({
        primary_config_id: 'cfg-1',
        routes: { inbox: null, ...routes },
      })
    );
    expect(res.status).toBe(status);
    expect(mocks.writes).toEqual([]);
  });

  it('refuses a personal default before any write', async () => {
    const res = await PUT(
      request({
        primary_config_id: 'cfg-personal',
        routes: { broadcast: 'cfg-1' },
      })
    );
    expect(res.status).toBe(409);
    expect(mocks.writes).toEqual([]);
  });

  it('clears nothing when the upsert is refused', async () => {
    mocks.upsert.mockResolvedValue({ error: refused });
    const res = await PUT(
      request({
        primary_config_id: 'cfg-1',
        routes: { inbox: null, broadcast: 'cfg-1' },
      })
    );
    expect(res.status).toBe(409);
    expect(mocks.writes).toEqual(['set']);
  });

  it('says which part was saved when a later write fails', async () => {
    mocks.clear.mockResolvedValue({ error: { message: 'connection reset' } });
    const res = await PUT(
      request({
        primary_config_id: 'cfg-1',
        routes: { inbox: null, broadcast: 'cfg-1' },
      })
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; saved: string[] };
    expect(body.error).toContain('Only a part was saved');
    expect(body.saved).toEqual(['the chosen numbers', 'the default number']);
  });

  it('saves nothing when the switch is no yes or no', async () => {
    const res = await PUT(request({ share_new_chats: 'yes' }));
    expect(res.status).toBe(400);
    expect(mocks.writes).toEqual([]);
  });

  it('saves all three', async () => {
    const res = await PUT(
      request({
        primary_config_id: 'cfg-1',
        routes: { inbox: null, broadcast: 'cfg-1' },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, updated: 2 });
  });
});

describe('new chats shared by the phones (466)', () => {
  beforeEach(useDb);

  const number = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    provider: 'openwa',
    label: id,
    wabaId: null,
    isPersonal: false,
    isPrimary: false,
    status: 'connected',
    ...over,
  });
  const official = number('official', { provider: 'meta' });
  const loadsOf = (...ids: string[]) => ({
    data: {
      on: true,
      numbers: ids.map((id) => ({
        id,
        today: 0,
        limit: 50,
        campaign_limit: 25,
        recent: 0,
        last_at: null,
        groups: 0,
        linked_at: null,
      })),
    },
  });

  it('says which phones share, in the order of the list', async () => {
    mocks.channels.mockResolvedValue([
      official,
      number('a', { isPrimary: true }),
      number('hr-line'),
      number('b'),
    ]);
    mocks.load.mockResolvedValue(loadsOf('b', 'a'));
    expect(await (await GET()).json()).toMatchObject({ shared: ['a', 'b'] });
  });

  it.each([
    ['sharing is off', { data: { on: false, numbers: [] } }],
    ['it cannot be read', { data: null, error: { message: 'no function' } }],
    ['the default has a job of its own', loadsOf('b', 'c')],
    ['one phone would share with itself', loadsOf('a')],
  ])('says that none do when %s', async (_why, load) => {
    mocks.channels.mockResolvedValue([
      number('a', { isPrimary: true }),
      number('b'),
      number('c'),
    ]);
    mocks.load.mockResolvedValue(load);
    expect(await (await GET()).json()).toMatchObject({ shared: null });
  });

  it('says on which numbers the AI answers (467)', async () => {
    mocks.channels.mockResolvedValue([
      official,
      number('a', { isPrimary: true }),
      number('hr-line'),
      number('own', { isPersonal: true }),
      number('b'),
    ]);
    const answersOn = async () => (await (await GET()).json()).ai_numbers;
    expect(await answersOn()).toBeNull();
    mocks.ai.mockReturnValue([{ reply_on_all_numbers: false }]);
    expect(await answersOn()).toBeNull();
    mocks.ai.mockReturnValue([{ reply_on_all_numbers: true }]);
    mocks.load.mockResolvedValue(loadsOf('a', 'b'));
    expect(await answersOn()).toEqual(['official', 'a', 'b']);
    // Which phone is an HR line is known only while they share.
    mocks.load.mockResolvedValue({ data: { on: false, numbers: [] } });
    expect(await answersOn()).toEqual(['official', 'a', 'hr-line', 'b']);
  });

  it('turns it on, and leaves a default that takes part', async () => {
    mocks.channels.mockResolvedValue([
      number('a', { isPrimary: true }),
      number('b'),
    ]);
    mocks.load.mockResolvedValue(loadsOf('a', 'b'));
    const res = await PUT(request({ share_new_chats: true }));
    expect(res.status).toBe(200);
    expect(mocks.share).toHaveBeenCalledWith(
      { share_new_chats: true },
      'account-1'
    );
    expect(mocks.writes).toEqual(['share']);
  });

  it('puts a connected phone in the place of the official number', async () => {
    mocks.channels.mockResolvedValue([
      { ...official, isPrimary: true },
      number('a', { status: 'disconnected' }),
      number('b'),
      number('c'),
    ]);
    mocks.load.mockResolvedValue(loadsOf('a', 'b', 'c'));
    expect((await PUT(request({ share_new_chats: true }))).status).toBe(200);
    expect(mocks.writes).toEqual(['share', 'primary']);
    expect(mocks.rpc).toHaveBeenCalledWith('set_primary_channel', {
      p_config_id: 'b',
    });
  });

  it('lets one number do it alone again', async () => {
    const res = await PUT(
      request({ share_new_chats: false, primary_config_id: 'cfg-1' })
    );
    expect(res.status).toBe(200);
    expect(mocks.share).toHaveBeenCalledWith(
      { share_new_chats: false },
      'account-1'
    );
    expect(mocks.writes).toEqual(['share', 'primary']);
  });

  it('a default can be chosen before 466 is applied, sharing not', async () => {
    mocks.share.mockResolvedValue({
      error: {
        code: 'PGRST204',
        message:
          "Could not find the 'share_new_chats' column of 'accounts' in the schema cache",
      },
    });
    const off = await PUT(
      request({ share_new_chats: false, primary_config_id: 'cfg-1' })
    );
    expect(off.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('set_primary_channel', {
      p_config_id: 'cfg-1',
    });
    const on = await PUT(request({ share_new_chats: true }));
    expect(on.status).toBe(500);
  });
});
