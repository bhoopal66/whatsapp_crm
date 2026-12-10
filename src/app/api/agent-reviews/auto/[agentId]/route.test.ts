// One agent's reviewed calls: the database decides who may ask.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requireRole: vi.fn(), rpc: vi.fn() }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));

import { GET } from './route';

const AGENT = '00000000-0000-4000-8000-000000000002';
const get = (agentId: string) =>
  GET(new Request('https://crm.example.com/x'), {
    params: Promise.resolve({ agentId }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.requireRole.mockResolvedValue({ supabase: { rpc: mocks.rpc } });
});

describe('GET /api/agent-reviews/auto/{agentId}', () => {
  it('answers the calls as the database gives them', async () => {
    const calls = [{ call_id: null, state: 'done', score: 7 }];
    mocks.rpc.mockResolvedValue({ data: calls, error: null });
    const res = await get(AGENT);
    expect(await res.json()).toEqual({ calls });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(mocks.rpc).toHaveBeenCalledWith('agent_call_review_calls', {
      p_agent: AGENT,
    });
  });

  it('is 404 for something that is not an id', async () => {
    expect((await get('nobody')).status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('is 403 when the database refuses, 503 when it fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501' } });
    expect((await get(AGENT)).status).toBe(403);
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '57014' } });
    expect((await get(AGENT)).status).toBe(503);
  });
});
