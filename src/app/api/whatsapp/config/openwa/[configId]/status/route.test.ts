import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  supabase: { tag: 'session-client' },
  admin: { tag: 'admin-client' },
  row: null as Record<string, unknown> | null,
  loadOpenWARow: vi.fn(),
  probeOpenWANumber: vi.fn(),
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

// The gateway is never reached: the probe itself is the lib's.
vi.mock('@/lib/whatsapp/openwa-number', () => ({
  loadOpenWARow: h.loadOpenWARow,
  probeOpenWANumber: h.probeOpenWANumber,
}));
vi.mock('@/lib/whatsapp/personal-numbers', () => ({
  personalNumbersAdmin: () => h.admin,
}));

import { GET } from './route';

const call = () =>
  GET(new Request('http://crm.test/x'), {
    params: Promise.resolve({ configId: 'cfg-1' }),
  });

beforeEach(() => {
  h.loadOpenWARow.mockReset();
  h.loadOpenWARow.mockImplementation(async () => h.row);
  h.probeOpenWANumber.mockReset();
  h.probeOpenWANumber.mockResolvedValue(Response.json({ status: 'ready' }));
});

describe('GET /api/whatsapp/config/openwa/[configId]/status', () => {
  it('reads a personal number too, for its badge', async () => {
    h.row = { id: 'cfg-1', is_personal: true };
    await call();
    expect(h.loadOpenWARow).toHaveBeenCalledWith(h.supabase, {
      accountId: 'acct-1',
      configId: 'cfg-1',
      includePersonal: true,
    });
  });

  it('never hands an admin a personal number’s QR code', async () => {
    h.row = { id: 'cfg-1', is_personal: true };
    await call();
    expect(h.probeOpenWANumber).toHaveBeenCalledWith(
      h.admin,
      'acct-1',
      h.row,
      expect.objectContaining({ withoutQr: true })
    );
  });

  it('keeps the QR code for a company number (its connect dialog)', async () => {
    h.row = { id: 'cfg-1', is_personal: false };
    await call();
    expect(h.probeOpenWANumber).toHaveBeenCalledWith(
      h.admin,
      'acct-1',
      h.row,
      expect.objectContaining({ withoutQr: false })
    );
  });
});
