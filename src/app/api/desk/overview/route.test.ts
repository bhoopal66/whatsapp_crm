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

beforeEach(() => vi.clearAllMocks());

describe('GET /api/desk/overview', () => {
  it('names only the coordinators the caller may see (449)', async () => {
    m.visible.mockResolvedValue({ data: ['u-a'], error: null });
    const bank = { to_verify: 1, ready: 0 };
    m.rpc.mockImplementation(async (fn: string) => ({
      data:
        fn === 'desk_overview_extra'
          ? [
              {
                ...bank,
                bank_code: 'RAK',
                primary_id: 'u-a',
                primary_name: 'Amal',
                second_id: 'u-b',
                second_name: 'Hidden',
              },
              {
                ...bank,
                bank_code: 'FAB',
                primary_id: 'u-b',
                primary_name: 'Hidden',
              },
            ]
          : [],
      error: null,
    }));
    const { banks } = await (await GET()).json();
    expect(banks).toMatchObject([
      { status: 'none', extra: { primaryName: 'Amal', secondName: '' } },
      // Somebody holds it, and nobody is second.
      { status: 'no_second', extra: { primaryName: '', secondName: null } },
    ]);
  });
});
