import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  brainSyncAccess: vi.fn(),
  cancelBrainTestRun: vi.fn(),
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
  cancelBrainTestRun: mocks.cancelBrainTestRun,
}));

import { BrainTestError } from '@/lib/brain-sync/test-runner';
import { POST } from './route';

const RUN = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const ctx = { params: Promise.resolve({ runId: RUN }) };
const req = () => new Request('http://x', { method: 'POST' });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireRole.mockResolvedValue({ accountId: 'a1', userId: 'u1' });
  mocks.brainSyncAccess.mockReturnValue({ enabled: true, dir: '/x' });
});

describe('POST /api/ai/brain/tests/[runId]/cancel', () => {
  it('answers 503 with the reason when brain sync is off', async () => {
    mocks.brainSyncAccess.mockReturnValue({
      enabled: false,
      reason: 'not_configured',
    });
    const res = await POST(req(), ctx);
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('not_configured');
    expect(mocks.cancelBrainTestRun).not.toHaveBeenCalled();
  });

  it('maps a BrainTestError to its status and code', async () => {
    mocks.cancelBrainTestRun.mockRejectedValue(
      new BrainTestError('not_active')
    );
    const res = await POST(req(), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_active');
  });

  it('cancels the run of the active account', async () => {
    mocks.cancelBrainTestRun.mockResolvedValue(undefined);
    const res = await POST(req(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.cancelBrainTestRun).toHaveBeenCalledWith({
      admin: 'admin',
      accountId: 'a1',
      runId: RUN,
    });
  });

  it('answers 404 for a malformed run id without reaching the database', async () => {
    const res = await POST(req(), {
      params: Promise.resolve({ runId: 'not-a-uuid' }),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe('run_not_found');
    expect(mocks.cancelBrainTestRun).not.toHaveBeenCalled();
  });
});
