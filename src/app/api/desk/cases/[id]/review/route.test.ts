import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ getCurrentAccount: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { POST } from './route';

const K = '22222222-2222-4222-8222-222222222222';
const call = (id: string) =>
  POST(new Request('http://x', { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('POST /api/desk/cases/[id]/review (376)', () => {
  it('asks for a review as the caller in the active account', async () => {
    m.rpc.mockResolvedValue({ data: true, error: null });
    const res = await call(K);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ queued: true });
    expect(m.rpc).toHaveBeenCalledWith('desk_case_request_review', {
      p_actor: 'u-1',
      p_account: 'acc-1',
      p_case: K,
    });
  });

  it('answers queued false when one is already on its way', async () => {
    m.rpc.mockResolvedValue({ data: false, error: null });
    expect(await (await call(K)).json()).toEqual({ queued: false });
  });

  it('refuses a malformed id before the database', async () => {
    const res = await call('not-a-uuid');
    expect(res.status).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['CASE_NOT_FOUND', 404],
    ['NOT_ALLOWED', 403],
    ['REVIEWER_OFF', 409],
    ['CASE_CLOSED', 409],
  ])('maps %s from the SQL to %i', async (hint, status) => {
    m.rpc.mockResolvedValue({
      data: null,
      error: { code: '23514', hint, message: 'x' },
    });
    const res = await call(K);
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(hint);
  });
});
