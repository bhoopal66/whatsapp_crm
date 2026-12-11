import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

import { PUT } from './route';

const USER = '11111111-1111-4111-8111-111111111111';

function put(body: unknown, userId = USER) {
  return PUT(
    new Request('http://localhost/x', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ userId }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({
    supabase: { rpc: mocks.rpc },
    accountId: 'a',
    userId: 'u',
    role: 'admin',
  });
});

describe('PUT whatsapp-number', () => {
  it('rejects a bad id and bad bodies without calling the RPC', async () => {
    expect((await put({ phone: null }, 'x')).status).toBe(400);
    for (const body of [
      'not json',
      {},
      { phone: 971501234567 },
      { phone: {} },
    ]) {
      const res = await put(body);
      expect(res.status).toBe(400);
    }
    expect(await (await put({})).json()).toEqual({
      error: 'Send a phone number, or null to remove it.',
    });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects an invalid number without calling the RPC', async () => {
    const res = await put({ phone: '050 123 4567' });
    expect(res.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('normalises the number to digits before the RPC', async () => {
    mocks.rpc.mockResolvedValue({ data: '971501234567', error: null });
    const res = await put({ phone: '+971 50 123 4567' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ phone: '971501234567' });
    expect(mocks.rpc).toHaveBeenCalledWith('set_member_whatsapp_number', {
      p_user_id: USER,
      p_phone: '971501234567',
    });
  });

  it('clears on null or blank', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: null });
    for (const phone of [null, '   ']) {
      const res = await put({ phone });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ phone: null });
    }
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenLastCalledWith('set_member_whatsapp_number', {
      p_user_id: USER,
      p_phone: null,
    });
  });

  it('maps RPC errors', async () => {
    const fail = (error: unknown) =>
      mocks.rpc.mockResolvedValue({ data: null, error });

    fail({ code: '42501', message: 'raw' });
    let res = await put({ phone: '971501234567' });
    expect(res.status).toBe(403);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('superadmin');
    expect(text).not.toMatch(/owner|raw/);

    fail({ code: '22023', hint: 'not_a_member' });
    res = await put({ phone: '971501234567' });
    expect(res.status).toBe(404);

    fail({ code: '22023', hint: 'invalid_phone' });
    res = await put({ phone: '971501234567' });
    expect(res.status).toBe(400);

    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    fail({ code: 'XX000', message: 'raw detail' });
    res = await put({ phone: '971501234567' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Could not save the WhatsApp number.',
    });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('returns the refusal of requireRole', async () => {
    mocks.requireRole.mockRejectedValue(new Error('nope'));
    const res = await put({ phone: null });
    expect(res.status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
