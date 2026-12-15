import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  run: vi.fn(),
  after: vi.fn(),
}));
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: h.after,
}));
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
  h.after.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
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
    expect(h.after).not.toHaveBeenCalled();
  });

  it('answers in time when it is still sending', async () => {
    vi.useFakeTimers();
    h.run.mockReturnValue(new Promise(() => {}));
    const res = POST();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await (await res).json()).toEqual({
      sent: 0,
      failed: 0,
      running: true,
    });
    expect(h.after).toHaveBeenCalledTimes(1);
  });

  it('says so when it could not start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.run.mockRejectedValue(new Error('no database'));
    expect((await POST()).status).toBe(500);
  });

  it('sends nothing for anyone else', async () => {
    h.requireRole.mockRejectedValue(new ForbiddenError('no'));
    expect((await POST()).status).toBe(403);
    expect(h.run).not.toHaveBeenCalled();
  });
});
