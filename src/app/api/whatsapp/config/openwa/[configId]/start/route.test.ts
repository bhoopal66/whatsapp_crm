import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  supabase: { tag: 'session-client' },
  authError: null as Error | null,
  row: null as Record<string, unknown> | null,
  loadOpenWARow: vi.fn(),
  startOpenWANumber: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.authError) throw h.authError;
    return {
      supabase: h.supabase,
      accountId: 'acct-1',
      userId: 'user-1',
      role: 'admin',
    };
  },
  toErrorResponse: () => new Response(null, { status: 403 }),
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

describe('POST /api/whatsapp/config/openwa/[configId]/start', () => {
  it('answers the role guard refusal and touches nothing', async () => {
    h.authError = new Error('Forbidden');
    const res = await call();
    expect(res.status).toBe(403);
    expect(h.loadOpenWARow).not.toHaveBeenCalled();
    expect(h.startOpenWANumber).not.toHaveBeenCalled();
  });

  it('answers 404 for a number not in the account', async () => {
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
    expect(await res.json()).toEqual({ error: 'Failed to read the number' });
    error.mockRestore();
  });

  it('starts the account’s own number', async () => {
    const res = await call();
    expect(h.loadOpenWARow).toHaveBeenCalledWith(h.supabase, {
      accountId: 'acct-1',
      configId: 'cfg-1',
    });
    expect(h.startOpenWANumber).toHaveBeenCalledWith('acct-1', h.row);
    expect(await res.json()).toEqual({
      started: true,
      status: 'disconnected',
    });
  });
});
