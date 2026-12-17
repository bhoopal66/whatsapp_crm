import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ rpc: vi.fn(), visible: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: async () => ({
    userId: 'u-me',
    accountId: 'acct-1',
    role: 'team_leader',
    salesRestricted: false,
    supabase: { rpc: m.visible },
  }),
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { GET } from './route';

beforeEach(() => {
  vi.clearAllMocks();
  const holder = (user_id: string, name: string) => ({
    user_id,
    name,
    on_leave: false,
    leave: [],
  });
  m.rpc.mockResolvedValue({
    data: [
      {
        bank_code: 'RAK',
        bank_name: 'RAKBANK',
        primary_user: 'u-b',
        second_user: 'u-a',
        cover_user: 'u-b',
        cover_level: 'primary',
        holders: [holder('u-a', 'Amal'), holder('u-b', 'Hidden')],
      },
    ],
    error: null,
  });
});

describe('GET /api/desk/cover', () => {
  it('names only the holders the caller may see (449)', async () => {
    m.visible.mockResolvedValue({ data: ['u-a'], error: null });
    const { banks } = await (await GET()).json();
    expect(banks).toMatchObject([
      {
        primaryUser: 'u-b',
        holders: [
          { userId: 'u-a', name: 'Amal' },
          { userId: 'u-b', name: '' },
        ],
      },
    ]);
  });

  it('answers an error, and no name, when it cannot ask whom they may see', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    m.visible.mockResolvedValue({ data: null, error: { message: 'down' } });
    const res = await GET();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toMatch(/Amal|Hidden/);
  });
});
