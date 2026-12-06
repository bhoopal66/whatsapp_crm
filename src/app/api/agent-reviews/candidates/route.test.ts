// The candidates come from a definer function; the route offers only
// those the leader's own client (RLS) can open.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  visible: new Set<string>(),
  fail: false,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));

import { GET } from './route';

const AGENT = '00000000-0000-4000-8000-000000000002';
const C1 = '00000000-0000-4000-8000-000000000011';
const C2 = '00000000-0000-4000-8000-000000000012';
const H1 = '00000000-0000-4000-8000-000000000021';
const H2 = '00000000-0000-4000-8000-000000000022';

const get = () =>
  GET(
    new Request(
      `https://crm.example.com/api/agent-reviews/candidates?agentId=${AGENT}`
    )
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.fail = false;
  mocks.visible = new Set([C1, H2]);
  mocks.requireRole.mockResolvedValue({
    accountId: 'a',
    userId: 'leader',
    role: 'team_leader',
    supabase: {
      rpc: mocks.rpc,
      from: () => ({
        select: () => ({
          in: async (_: string, ids: string[]) =>
            mocks.fail
              ? { data: null, error: { message: 'x' } }
              : {
                  data: ids
                    .filter((id) => mocks.visible.has(id))
                    .map((id) => ({ id })),
                  error: null,
                },
        }),
      }),
    },
  });
  mocks.rpc.mockResolvedValue({
    data: {
      calls: [
        { id: C1, happened_at: 'x', direction: 'inbound', talk_seconds: 1 },
        { id: C2, happened_at: 'x', direction: 'inbound', talk_seconds: 1 },
      ],
      chats: [
        { id: H1, happened_at: 'x', agent_messages: 1 },
        { id: H2, happened_at: 'x', agent_messages: 1 },
      ],
      window_starts_at: 'x',
      reviews: 0,
    },
    error: null,
  });
});

describe('GET /api/agent-reviews/candidates', () => {
  it('offers only the calls and chats the leader can open', async () => {
    const body = await (await get()).json();
    expect(body.calls.map((c: { id: string }) => c.id)).toEqual([C1]);
    expect(body.chats.map((c: { id: string }) => c.id)).toEqual([H2]);
  });

  it('offers nothing when the visibility read fails', async () => {
    mocks.fail = true;
    expect((await get()).status).toBe(503);
  });

  it('is 403 for someone who does not lead the agent', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'not_team_leader' },
    });
    expect((await get()).status).toBe(403);
  });
});
