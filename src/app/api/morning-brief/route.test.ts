import { beforeEach, describe, expect, it, vi } from 'vitest';

// /api/morning-brief: GET says whether the brief is on in the caller's
// active workspace; POST builds the caller's brief only while it is on.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  enabled: vi.fn(),
  buildBrief: vi.fn(),
  storeBrief: vi.fn(),
  admin: { tag: 'service-role' },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => mocks.admin }));
vi.mock('@/lib/morning-brief/settings', () => ({
  morningBriefEnabled: mocks.enabled,
}));
vi.mock('@/lib/morning-brief/build', () => ({
  buildBrief: mocks.buildBrief,
  storeBrief: mocks.storeBrief,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { morningBriefBuild: {} },
}));
vi.mock('@/lib/staff-alerts/zone', () => ({
  staffAlertTimeZone: async () => 'Asia/Dubai',
}));

import { GET, POST } from './route';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({
    accountId: 'acc-active',
    userId: 'u1',
    role: 'viewer',
  });
  mocks.buildBrief.mockResolvedValue({
    items: [],
    today: [],
    contactIds: [],
    aiUsed: false,
  });
  mocks.storeBrief.mockResolvedValue('brief-1');
});

describe('POST /api/morning-brief', () => {
  it('answers 409 and builds nothing while the brief is off', async () => {
    mocks.enabled.mockResolvedValue(false);
    const res = await POST();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'The morning brief is off in this workspace',
    });
    expect(mocks.enabled).toHaveBeenCalledWith(mocks.admin, 'acc-active');
    expect(mocks.buildBrief).not.toHaveBeenCalled();
    expect(mocks.storeBrief).not.toHaveBeenCalled();
  });

  it('builds and keeps the brief while it is on', async () => {
    mocks.enabled.mockResolvedValue(true);
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'brief-1' });
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(mocks.buildBrief.mock.calls[0][1]).toMatchObject({
      accountId: 'acc-active',
      userId: 'u1',
    });
  });
});

describe('GET /api/morning-brief', () => {
  it.each([true, false])(
    'answers { enabled: %s } for the active workspace',
    async (on) => {
      mocks.enabled.mockResolvedValue(on);
      const res = await GET();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ enabled: on });
      expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
      expect(mocks.enabled).toHaveBeenCalledWith(mocks.admin, 'acc-active');
    }
  );

  it('answers the auth error for someone who may not ask', async () => {
    mocks.requireRole.mockRejectedValue(new Error('forbidden'));
    const res = await GET();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'auth failed' });
    expect(mocks.enabled).not.toHaveBeenCalled();
  });
});
