import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  checkRateLimit: vi.fn(),
  enabled: true,
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { brain_enabled: m.enabled },
            error: null,
          }),
        }),
      }),
    }),
    rpc: m.rpc,
  }),
}));
vi.mock('@/lib/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: m.checkRateLimit,
}));

import { RATE_LIMITS } from '@/lib/rate-limit';

import { POST as MARK } from './route';
import { POST as UNDO } from './undo/route';

const OLD = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';
const asRole = (role: string, salesRestricted = false) =>
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acct-1',
    role,
    salesRestricted,
    supabase: {},
  });
const req = (body: unknown) =>
  new Request('http://x', { method: 'POST', body: JSON.stringify(body) });
const refuse = (hint: string) =>
  m.rpc.mockResolvedValue({
    data: null,
    error: { code: 'P0001', hint, message: 'secret detail' },
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.enabled = true;
  asRole('agent');
  m.checkRateLimit.mockReturnValue({
    success: true,
    limit: 30,
    remaining: 29,
    reset: Date.now() + 60_000,
  });
  m.rpc.mockResolvedValue({ data: true, error: null });
});

describe('POST /api/brain/replaced', () => {
  it('marks as the session, by the given item, 200 { changed }', async () => {
    const res = await MARK(
      req({ itemId: OLD, replacedBy: NEW, accountId: 'acct-evil' })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: true });
    expect(m.rpc).toHaveBeenCalledWith('brain_item_mark_replaced', {
      p_actor: 'u-1',
      p_account: 'acct-1',
      p_old: OLD,
      p_new: NEW,
    });
    expect(m.checkRateLimit).toHaveBeenCalledWith(
      'brain:mark:u-1',
      RATE_LIMITS.adminAction
    );
  });

  it('marks replaced by nothing when replacedBy is absent; false = no change', async () => {
    m.rpc.mockResolvedValue({ data: false, error: null });
    const res = await MARK(req({ itemId: OLD }));
    expect(await res.json()).toEqual({ changed: false });
    expect(m.rpc).toHaveBeenCalledWith('brain_item_mark_replaced', {
      p_actor: 'u-1',
      p_account: 'acct-1',
      p_old: OLD,
      p_new: null,
    });
  });

  it('maps each refusal to its status with { error: hint }, never the message', async () => {
    for (const [hint, status] of [
      ['ITEM_NOT_FOUND', 404],
      ['NOT_ALLOWED', 403],
      ['TARGET_REPLACED', 409],
      ['SCOPE_INVALID', 400],
    ] as const) {
      refuse(hint);
      const res = await MARK(req({ itemId: OLD, replacedBy: NEW }));
      expect(res.status, hint).toBe(status);
      expect(await res.json()).toEqual({ error: hint });
    }
  });

  it('answers 500 on a store failure', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '08006' } });
    expect((await MARK(req({ itemId: OLD }))).status).toBe(500);
  });

  it('answers 400 for invalid bodies, without a call', async () => {
    for (const b of [
      {},
      { itemId: 'nope' },
      { itemId: OLD, replacedBy: 'nope' },
      { itemId: 7 },
    ])
      expect((await MARK(req(b))).status, JSON.stringify(b)).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('refuses a viewer, a restricted department, a switched-off account and a spent bucket', async () => {
    asRole('viewer');
    expect((await MARK(req({ itemId: OLD }))).status).toBe(403);
    asRole('agent', true);
    expect((await MARK(req({ itemId: OLD }))).status).toBe(403);
    asRole('agent');
    m.enabled = false;
    const off = await MARK(req({ itemId: OLD }));
    expect(off.status).toBe(403);
    expect(await off.json()).toEqual({ error: 'brain_disabled' });
    m.enabled = true;
    m.checkRateLimit.mockReturnValue({
      success: false,
      limit: 30,
      remaining: 0,
      reset: Date.now() + 60_000,
    });
    expect((await MARK(req({ itemId: OLD }))).status).toBe(429);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});

describe('POST /api/brain/replaced/undo', () => {
  it('undoes as the session, 200 { changed }', async () => {
    const res = await UNDO(req({ itemId: OLD, accountId: 'acct-evil' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: true });
    expect(m.rpc).toHaveBeenCalledWith('brain_item_unmark_replaced', {
      p_actor: 'u-1',
      p_account: 'acct-1',
      p_old: OLD,
    });
    expect(m.checkRateLimit).toHaveBeenCalledWith(
      'brain:mark:u-1',
      RATE_LIMITS.adminAction
    );
  });

  it('no active mark: changed false', async () => {
    m.rpc.mockResolvedValue({ data: false, error: null });
    expect(await (await UNDO(req({ itemId: OLD }))).json()).toEqual({
      changed: false,
    });
  });

  it('maps ITEM_NOT_FOUND to 404 and NOT_ALLOWED to 403', async () => {
    for (const [hint, status] of [
      ['ITEM_NOT_FOUND', 404],
      ['NOT_ALLOWED', 403],
    ] as const) {
      refuse(hint);
      const res = await UNDO(req({ itemId: OLD }));
      expect(res.status, hint).toBe(status);
      expect(await res.json()).toEqual({ error: hint });
    }
  });

  it('answers 400 for invalid bodies, without a call', async () => {
    for (const b of [{}, { itemId: 'nope' }, { itemId: null }])
      expect((await UNDO(req(b))).status, JSON.stringify(b)).toBe(400);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('refuses a viewer, a restricted department, a switched-off account and a spent bucket', async () => {
    asRole('viewer');
    expect((await UNDO(req({ itemId: OLD }))).status).toBe(403);
    asRole('agent', true);
    expect((await UNDO(req({ itemId: OLD }))).status).toBe(403);
    asRole('agent');
    m.enabled = false;
    expect((await UNDO(req({ itemId: OLD }))).status).toBe(403);
    m.enabled = true;
    m.checkRateLimit.mockReturnValue({
      success: false,
      limit: 30,
      remaining: 0,
      reset: Date.now() + 60_000,
    });
    expect((await UNDO(req({ itemId: OLD }))).status).toBe(429);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});
