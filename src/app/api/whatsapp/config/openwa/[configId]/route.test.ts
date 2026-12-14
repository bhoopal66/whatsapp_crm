import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  supabase: { tag: 'session-client' },
  admin: { tag: 'admin-client' },
  row: null as Record<string, unknown> | null,
  loadOpenWARow: vi.fn(),
  disconnectOpenWANumber: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    supabase: h.supabase,
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'admin',
  }),
  toErrorResponse: () => new Response(null, { status: 403 }),
}));

// The gateway is never reached: the teardown itself is the lib's.
vi.mock('@/lib/whatsapp/openwa-number', () => ({
  loadOpenWARow: h.loadOpenWARow,
  disconnectOpenWANumber: h.disconnectOpenWANumber,
}));
vi.mock('@/lib/whatsapp/personal-numbers', () => ({
  personalNumbersAdmin: () => h.admin,
}));

import { DELETE } from './route';

const call = () =>
  DELETE(new Request('http://crm.test/x', { method: 'DELETE' }), {
    params: Promise.resolve({ configId: 'cfg-1' }),
  });

beforeEach(() => {
  h.loadOpenWARow.mockReset();
  h.loadOpenWARow.mockImplementation(async () => h.row);
  h.disconnectOpenWANumber.mockReset();
  h.disconnectOpenWANumber.mockResolvedValue(
    Response.json({ ok: true, gatewayCleanup: 'complete' })
  );
});

describe('DELETE /api/whatsapp/config/openwa/[configId]', () => {
  it('lets an admin remove a staff member’s personal number', async () => {
    // A leaver's number, or one whose permission is being withdrawn
    // (Members: "Disconnect their WhatsApp first").
    h.row = { id: 'cfg-1', is_personal: true };
    const res = await call();
    expect(h.loadOpenWARow).toHaveBeenCalledWith(h.supabase, {
      accountId: 'acct-1',
      configId: 'cfg-1',
      includePersonal: true,
    });
    expect(h.disconnectOpenWANumber).toHaveBeenCalledWith(
      h.admin,
      'acct-1',
      h.row,
      { force: false }
    );
    expect(res.status).toBe(200);
  });
});
