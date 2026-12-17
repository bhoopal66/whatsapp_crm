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

import { CHOOSE_VISIBLE } from '@/lib/auth/people-visibility';

import { PUT } from './route';

const U = '11111111-1111-4111-8111-111111111111';
const put = (userId: string | null) =>
  PUT(
    new Request('http://x', { method: 'PUT', body: JSON.stringify({ userId }) })
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.visible.mockResolvedValue({ data: [U], error: null });
  m.rpc.mockResolvedValue({ data: [], error: null });
});

describe('PUT /api/desk/duty', () => {
  it('puts on duty somebody the caller may see, or nobody', async () => {
    expect((await put(U)).status).toBe(200);
    expect(m.rpc).toHaveBeenLastCalledWith(
      'desk_duty_set',
      expect.objectContaining({ p_account: 'acct-1', p_user: U })
    );
    expect((await put(null)).status).toBe(200);
    expect(m.rpc).toHaveBeenLastCalledWith(
      'desk_duty_set',
      expect.objectContaining({ p_user: null })
    );
  });

  it('refuses somebody the caller may not see (449)', async () => {
    m.visible.mockResolvedValue({ data: ['u-me'], error: null });
    const res = await put(U);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: CHOOSE_VISIBLE });
    expect(m.rpc).not.toHaveBeenCalled();
  });
});
