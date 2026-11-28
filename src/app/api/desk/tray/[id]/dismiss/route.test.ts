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

const TRAY = '11111111-1111-4111-8111-111111111111';
const ctx = { userId: 'u-1', accountId: 'acc-1', salesRestricted: false };
const post = () =>
  new Request('http://x', {
    method: 'POST',
    body: JSON.stringify({ reason: 'not a case document' }),
  });
const params = { params: Promise.resolve({ id: TRAY }) };

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue(ctx);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /api/desk/tray/[id]/dismiss', () => {
  it('dismisses, then records the outcome', async () => {
    m.rpc.mockResolvedValue({ data: null, error: null });
    const res = await POST(post(), params);
    expect(await res.json()).toEqual({ ok: true });
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_tray_dismiss',
      'desk_suggestion_outcome',
    ]);
  });

  it.each([
    ['an error', { data: null, error: { code: 'XX000' } }],
    ['a throw', new Error('network')],
  ])(
    'a record that fails with %s never blocks the dismissal',
    async (_n, bad) => {
      m.rpc.mockResolvedValueOnce({ data: null, error: null });
      if (bad instanceof Error) m.rpc.mockRejectedValueOnce(bad);
      else m.rpc.mockResolvedValueOnce(bad);
      const res = await POST(post(), params);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(m.rpc).toHaveBeenCalledTimes(2);
    }
  );
});
