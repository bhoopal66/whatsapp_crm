import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const requireRole = vi.fn();
const status = vi.fn();
vi.mock('@/lib/auth/account', () => ({
  requireRole: (r: string) => requireRole(r),
  toErrorResponse: () =>
    NextResponse.json({ error: 'forbidden' }, { status: 403 }),
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({}),
}));
vi.mock('@/lib/db-schema/check', () => ({
  cachedSchemaStatus: (_c: unknown, o: unknown) => status(o),
}));

import { GET } from './route';

const req = (q = '') => new NextRequest(`http://x/api/database-status${q}`);

describe('GET /api/database-status', () => {
  beforeEach(() => {
    requireRole.mockReset();
    status.mockReset();
  });

  it('is for admins, and asks nothing of a refused caller', async () => {
    requireRole.mockRejectedValue(new Error('no'));
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(requireRole).toHaveBeenCalledWith('admin');
    expect(status).not.toHaveBeenCalled();
  });

  it('returns the status, fresh only when asked', async () => {
    requireRole.mockResolvedValue({});
    status.mockResolvedValue({ state: 'behind', missing: ['457_x.sql'] });
    const res = await GET(req());
    expect(await res.json()).toEqual({
      state: 'behind',
      missing: ['457_x.sql'],
    });
    expect(status).toHaveBeenLastCalledWith({ fresh: false });
    await GET(req('?fresh=1'));
    expect(status).toHaveBeenLastCalledWith({ fresh: true });
  });
});
