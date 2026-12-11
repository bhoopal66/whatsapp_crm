// Failed automatic reviews back in the queue: an owner or admin only.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  limited: false,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: !mocks.limited }),
  rateLimitResponse: () => Response.json({ error: 'Slow' }, { status: 429 }),
  RATE_LIMITS: { adminAction: {} },
}));

import { POST } from './route';

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return {
      accountId: 'acc',
      userId: 'me',
      role,
      supabase: { rpc: mocks.rpc },
    };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.limited = false;
  mocks.rpc.mockResolvedValue({ data: 4, error: null });
});

describe('POST /api/agent-reviews/auto/retry', () => {
  it('says how many were put back', async () => {
    as('admin');
    expect(await (await POST()).json()).toEqual({ retried: 4 });
    expect(mocks.rpc).toHaveBeenCalledWith('agent_call_review_retry_failed');
  });

  it('refuses a team leader, and whoever the database refuses', async () => {
    as('team_leader');
    expect((await POST()).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    as('admin');
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501' } });
    expect((await POST()).status).toBe(403);
  });

  it('is 503 on a database error, 429 when asked too often', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    expect((await POST()).status).toBe(503);
    mocks.rpc.mockClear();
    mocks.limited = true;
    expect((await POST()).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
