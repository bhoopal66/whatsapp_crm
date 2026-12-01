import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
  startBrainTestRun: vi.fn(),
}));

vi.mock('@/lib/auth/account', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/auth/account')>(
      '@/lib/auth/account'
    );
  return {
    requireRole: mocks.requireRole,
    toErrorResponse: actual.toErrorResponse,
  };
});
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => 'admin' }));
vi.mock('@/lib/brain-sync/access', () => ({
  brainSyncAccess: mocks.brainSyncAccess,
}));
vi.mock('@/lib/brain-sync/test-runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-sync/test-runner')>()),
  startBrainTestRun: mocks.startBrainTestRun,
}));

import { BrainTestError } from '@/lib/brain-sync/test-runner';
import { POST } from './route';

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireRole.mockResolvedValue({ accountId: 'a1', userId: 'u1' });
  mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/x' });
});

describe('POST /api/ai/brain/tests', () => {
  it('answers 503 with the reason when brain sync is off', async () => {
    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_allowed',
    });
    const res = await POST();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('not_allowed');
    expect(mocks.startBrainTestRun).not.toHaveBeenCalled();
  });

  it('maps a BrainTestError to its status, message and code', async () => {
    mocks.startBrainTestRun.mockRejectedValue(new BrainTestError('daily_cap'));
    const res = await POST();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: expect.stringContaining('24 hours'),
      code: 'daily_cap',
    });
  });

  it('queues a run and returns its id', async () => {
    mocks.startBrainTestRun.mockResolvedValue({ runId: 'r1' });
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ run_id: 'r1' });
    expect(mocks.startBrainTestRun).toHaveBeenCalledWith({
      admin: 'admin',
      accountId: 'a1',
      userId: 'u1',
    });
  });
});
