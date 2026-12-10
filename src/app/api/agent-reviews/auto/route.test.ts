// The scores go to whoever the database shows them; what the setup still
// needs and whose AI it is go only to an owner or admin, and the AI key
// to nobody.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  limited: false,
  setup: vi.fn(),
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
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => 'service' }));
vi.mock('@/lib/agent-reviews/auto-setup', () => ({
  readAutoReviewSetup: mocks.setup,
}));

import { GET, PUT } from './route';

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

const overview = (can_manage: boolean) => ({
  enabled: true,
  can_manage,
  last_run_at: null,
  paused_reason: null,
  paused_since: null,
  agents: [],
});
const put = (body: string) =>
  PUT(
    new Request('https://crm.example.com/api/agent-reviews/auto', {
      method: 'PUT',
      body,
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.limited = false;
  mocks.setup.mockResolvedValue({
    blocked: 'speech_not_set_up',
    ai: { provider: 'deepseek', apiKey: 'sk-secret', model: 'm' },
  });
});

describe('GET /api/agent-reviews/auto', () => {
  it('tells a manager what is missing and whose AI it is, never the key', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: overview(true), error: null });
    const res = await GET();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      overview: overview(true),
      blocked: 'speech_not_set_up',
      provider: 'deepseek',
    });
    expect(text).not.toContain('apiKey');
    expect(text).not.toContain('sk-secret');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.rpc).toHaveBeenCalledWith('agent_call_review_overview');
    expect(mocks.setup).toHaveBeenCalledWith('service', 'acc');
  });

  it('tells someone who cannot manage nothing of the setup', async () => {
    as('team_leader');
    mocks.rpc.mockResolvedValue({ data: overview(false), error: null });
    expect(await (await GET()).json()).toEqual({
      overview: overview(false),
      blocked: null,
      provider: null,
    });
    expect(mocks.setup).not.toHaveBeenCalled();
  });

  it('answers null for someone who sees nobody, setup unread', async () => {
    as('viewer');
    mocks.rpc.mockResolvedValue({ data: null, error: null });
    expect(await (await GET()).json()).toEqual({
      overview: null,
      blocked: null,
      provider: null,
    });
    expect(mocks.setup).not.toHaveBeenCalled();
  });

  it('has no provider when the workspace has no usable AI', async () => {
    as('owner');
    mocks.rpc.mockResolvedValue({ data: overview(true), error: null });
    mocks.setup.mockResolvedValue({ blocked: 'ai_off', ai: null });
    expect(await (await GET()).json()).toMatchObject({
      blocked: 'ai_off',
      provider: null,
    });
  });

  it('still sends the scores when the setup cannot be read', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: overview(true), error: null });
    mocks.setup.mockRejectedValue(new Error('db down'));
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      overview: overview(true),
      blocked: null,
      provider: null,
    });
  });

  it('shows nothing before migration 413', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202' } });
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      overview: null,
      blocked: null,
      provider: null,
    });
  });

  it('is 503 on any other database error, without its words', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '57014', message: 'statement timeout' },
    });
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('statement timeout');
  });
});

describe('PUT /api/agent-reviews/auto', () => {
  it.each([true, false])('saves %s', async (enabled) => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: enabled, error: null });
    const res = await put(JSON.stringify({ enabled }));
    expect(await res.json()).toEqual({ enabled });
    expect(mocks.rpc).toHaveBeenCalledWith('agent_call_review_set_enabled', {
      p_enabled: enabled,
    });
  });

  it.each(['{"enabled":"true"}', '{"enabled":1}', '{}', 'null', 'no json'])(
    'is 400 for %s',
    async (body) => {
      as('admin');
      expect((await put(body)).status).toBe(400);
      expect(mocks.rpc).not.toHaveBeenCalled();
    }
  );

  it('refuses a team leader and, from the database, anyone demoted since', async () => {
    as('team_leader');
    expect((await put('{"enabled":true}')).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
    as('admin');
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501' } });
    expect((await put('{"enabled":true}')).status).toBe(403);
  });

  it('is 503 when it could not be saved, 429 when asked too often', async () => {
    as('admin');
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    expect((await put('{"enabled":true}')).status).toBe(503);
    mocks.rpc.mockClear();
    mocks.limited = true;
    expect((await put('{"enabled":true}')).status).toBe(429);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
