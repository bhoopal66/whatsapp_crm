import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  service: { tag: 'service-role' },
  authError: null as Error | null,
  row: null as Record<string, unknown> | null,
  loadOpenWARow: vi.fn(),
  startOpenWANumber: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    if (h.authError) throw h.authError;
    return {
      supabase: { tag: 'session-client' },
      accountId: 'acct-1',
      userId: 'user-1',
      role: 'agent',
    };
  },
  toErrorResponse: () => new Response(null, { status: 401 }),
}));

vi.mock('@/lib/whatsapp/personal-numbers', () => ({
  personalNumbersAdmin: () => h.service,
}));

// The gateway is never reached: the start itself is the lib's.
vi.mock('@/lib/whatsapp/openwa-number', () => ({
  loadOpenWARow: h.loadOpenWARow,
  startOpenWANumber: h.startOpenWANumber,
}));

import { POST } from './route';

const call = () =>
  POST(new Request('http://crm.test/x', { method: 'POST' }), {
    params: Promise.resolve({ configId: 'cfg-1' }),
  });

beforeEach(() => {
  h.authError = null;
  h.row = { id: 'cfg-1', phone_number_id: 'sess-1' };
  h.loadOpenWARow.mockReset();
  h.loadOpenWARow.mockImplementation(async () => h.row);
  h.startOpenWANumber.mockReset();
  h.startOpenWANumber.mockResolvedValue(
    Response.json({ started: true, status: 'disconnected' })
  );
});

describe('POST /api/whatsapp/personal/[configId]/start', () => {
  it('answers a signed-out caller and touches nothing', async () => {
    h.authError = new Error('Unauthorized');
    const res = await call();
    expect(res.status).toBe(401);
    expect(h.loadOpenWARow).not.toHaveBeenCalled();
    expect(h.startOpenWANumber).not.toHaveBeenCalled();
  });

  it('reads only the caller’s own number', async () => {
    await call();
    expect(h.loadOpenWARow).toHaveBeenCalledWith(h.service, {
      accountId: 'acct-1',
      configId: 'cfg-1',
      ownerId: 'user-1',
    });
  });

  it('answers 404 for anyone else’s number', async () => {
    h.row = null;
    const res = await call();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Number not found' });
    expect(h.startOpenWANumber).not.toHaveBeenCalled();
  });

  it('answers 500 when the row cannot be read', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.loadOpenWARow.mockRejectedValue(new Error('connection reset'));
    const res = await call();
    expect(res.status).toBe(500);
    error.mockRestore();
  });

  it('starts the caller’s number in their active account', async () => {
    const res = await call();
    expect(h.startOpenWANumber).toHaveBeenCalledWith('acct-1', h.row);
    expect(await res.json()).toEqual({
      started: true,
      status: 'disconnected',
    });
  });
});
