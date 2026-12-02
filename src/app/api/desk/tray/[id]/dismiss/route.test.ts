import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ rpc: m.rpc }),
}));

import { POST } from './route';

const TRAY = '11111111-1111-4111-8111-111111111111';
const params = { params: Promise.resolve({ id: TRAY }) };
const post = (body: unknown) =>
  POST(
    new Request('http://x', { method: 'POST', body: JSON.stringify(body) }),
    params
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acc-1',
    salesRestricted: false,
  });
});

describe('POST /api/desk/tray/[id]/dismiss', () => {
  it('dismisses, then records the decision for Jev (250)', async () => {
    m.rpc
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: 1, error: null });
    const res = await post({ reason: 'not a case document' });
    expect(await res.json()).toEqual({ ok: true });
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual([
      'desk_tray_dismiss',
      'desk_jev_tray_decide',
    ]);
    expect(m.rpc.mock.calls[1]![1]).toEqual({
      p_actor: 'u-1',
      p_account: 'acc-1',
      p_tray: TRAY,
    });
  });

  it('the decision hook failing never blocks the dismissal', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.rpc
      .mockResolvedValueOnce({ data: null, error: null })
      .mockRejectedValueOnce(new Error('down'));
    let res = await post({ reason: 'not a case document' });
    expect(res.status).toBe(200);
    m.rpc
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({
        data: null,
        error: { code: '23514', hint: 'TRAY_NOT_FOUND' },
      });
    res = await post({ reason: 'not a case document' });
    expect(res.status).toBe(200);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('a refused dismissal records no decision', async () => {
    m.rpc.mockResolvedValueOnce({
      data: null,
      error: { code: '23514', hint: 'TRAY_NOT_OPEN', message: 'x' },
    });
    const res = await post({ reason: 'not a case document' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(m.rpc.mock.calls.map((c) => c[0])).toEqual(['desk_tray_dismiss']);
  });
});
