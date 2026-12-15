import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ requireRole: vi.fn(), run: vi.fn() }));
vi.mock('@/lib/auth/account', async (original) => ({
  ...(await original<typeof import('@/lib/auth/account')>()),
  requireRole: h.requireRole,
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => 'service role',
}));
vi.mock('@/lib/staff-alerts/to-submit-run', () => ({
  runToSubmitAlerts: h.run,
}));

import { ForbiddenError } from '@/lib/auth/account';
import { POST } from './route';

beforeEach(() => {
  h.requireRole
    .mockReset()
    .mockResolvedValue({ accountId: 'acc', userId: 'boss' });
  h.run.mockReset().mockResolvedValue({ sent: 2, failed: 1 });
});

describe('POST /api/staff-alerts/to-submit', () => {
  it("sends the caller's workspace's summaries for an admin", async () => {
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: 2, failed: 1 });
    expect(h.requireRole).toHaveBeenCalledWith('admin');
    expect(h.run).toHaveBeenCalledWith('service role', {
      accountId: 'acc',
      userId: 'boss',
    });
  });

  it('sends nothing for anyone else', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    expect((await POST()).status).toBe(403);
    expect(h.run).not.toHaveBeenCalled();
  });
});
