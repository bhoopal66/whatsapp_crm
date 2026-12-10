// Analysing a new agent's conversation: only one agent_review_candidates
// lists for this leader, only with the Assistant on, the chat read on
// the leader's own client from the agent's window, and the report
// handed back with a pass the save route accepts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { verifyAnalysis } from '@/lib/agent-reviews/signature';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  rpc: vi.fn(),
  messages: vi.fn(),
  generateReply: vi.fn(),
  execute: vi.fn(),
  enabled: vi.fn(),
  filters: [] as unknown[][],
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: async () => ({ provider: 'openai', model: 'm-1' }),
}));
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
}));
vi.mock('@/lib/chat-assist/settings', () => ({
  readChatAssistEnabled: mocks.enabled,
}));
vi.mock('@/lib/call-assist/router', () => ({
  createCallAssistRouter: () => ({ router: { execute: mocks.execute } }),
  callAssistContext: (x: unknown) => x,
}));
vi.mock('@/lib/pbx/admin', () => ({ pbxServiceDb: () => ({}) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}));

import { POST } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const LEADER = '00000000-0000-4000-8000-000000000001';
const AGENT = '00000000-0000-4000-8000-000000000002';
const CHAT = '00000000-0000-4000-8000-000000000004';
const CALL = '00000000-0000-4000-8000-000000000003';
const WINDOW = '2026-12-01T00:00:00.000Z';

function chain() {
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'gte', 'lt', 'order'])
    q[m] = (...args: unknown[]) => {
      mocks.filters.push([m, ...args]);
      return q;
    };
  q.limit = async () => mocks.messages();
  return q;
}

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return {
      accountId: A,
      userId: LEADER,
      role,
      supabase: { rpc: mocks.rpc, from: () => chain() },
    };
  });
}

const post = (body: unknown) =>
  POST(
    new Request('https://crm.example.com/api/agent-reviews/analyse', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.filters.length = 0;
  as('team_leader');
  mocks.enabled.mockResolvedValue(true);
  mocks.rpc.mockResolvedValue({
    data: {
      calls: [
        {
          id: CALL,
          happened_at: WINDOW,
          direction: 'inbound',
          talk_seconds: 60,
        },
      ],
      chats: [{ id: CHAT, happened_at: WINDOW, agent_messages: 2 }],
      window_starts_at: WINDOW,
      reviews: 0,
    },
    error: null,
  });
  mocks.messages.mockResolvedValue({
    data: [
      {
        sender_type: 'agent',
        sender_id: AGENT,
        content_text: 'Happy to help',
        created_at: '2026-12-02T10:01:00Z',
      },
      {
        sender_type: 'customer',
        sender_id: null,
        content_text: 'What are the fees?',
        created_at: '2026-12-02T10:00:00Z',
      },
    ],
    error: null,
  });
  mocks.generateReply.mockResolvedValue({
    text: JSON.stringify({
      painPoints: ['Fees'],
      coaching: { score: 7, strengths: ['Quick'], improvements: [] },
    }),
    usage: {},
  });
});

describe('POST /api/agent-reviews/analyse', () => {
  it("reads the chat from the agent's window and returns a report with a valid pass", async () => {
    const res = await post({ agentId: AGENT, kind: 'chat', targetId: CHAT });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.analysis.coaching.score).toBe(7);
    expect(mocks.filters).toContainEqual(['eq', 'conversation_id', CHAT]);
    expect(mocks.filters).toContainEqual(['gte', 'created_at', WINDOW]);
    const sent = mocks.generateReply.mock.calls[0][0].messages[0].content;
    expect(sent).toContain(
      'Customer: What are the fees?\nAgent: Happy to help'
    );
    expect(
      verifyAnalysis(
        {
          userId: LEADER,
          accountId: A,
          agentId: AGENT,
          kind: 'chat',
          targetId: CHAT,
        },
        body.analysis,
        body.pass
      )
    ).not.toBeNull();
  });

  it('is 404 for a conversation the candidates do not list, with no model call', async () => {
    const other = '00000000-0000-4000-8000-000000000009';
    const res = await post({ agentId: AGENT, kind: 'chat', targetId: other });
    expect(res.status).toBe(404);
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('is 403 when the caller does not lead the agent', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'not_team_leader' },
    });
    expect(
      (await post({ agentId: AGENT, kind: 'call', targetId: CALL })).status
    ).toBe(403);
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('answers a failing candidates RPC as 503, never with the database wording', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'canceling statement due to statement timeout' },
    });
    const res = await post({ agentId: AGENT, kind: 'call', targetId: CALL });
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('statement');
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('answers not_new_agent as 409', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { message: 'not_new_agent' },
    });
    const res = await post({ agentId: AGENT, kind: 'call', targetId: CALL });
    expect(res.status).toBe(409);
  });

  it('never reaches the model with the Assistant off', async () => {
    mocks.enabled.mockResolvedValue(false);
    const res = await post({ agentId: AGENT, kind: 'call', targetId: CALL });
    expect(res.status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('reads a call through the guarded call_read', async () => {
    mocks.execute.mockResolvedValue({
      status: 'ok',
      result: {
        facts: { direction: 'inbound', day: '2026-12-02', talkSeconds: 60 },
        transcript: 'We discussed fees.',
      },
    });
    const res = await post({ agentId: AGENT, kind: 'call', targetId: CALL });
    expect(res.status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledWith(expect.anything(), {
      tool: 'call_read',
      args: { callId: CALL },
    });
  });

  it('is 409 for a call offered without a transcript, with no model call (412)', async () => {
    mocks.rpc.mockResolvedValue({
      data: {
        calls: [
          {
            id: CALL,
            happened_at: WINDOW,
            direction: 'inbound',
            talk_seconds: 60,
            has_transcript: false,
          },
        ],
        chats: [],
        window_starts_at: WINDOW,
        reviews: 0,
      },
      error: null,
    });
    const res = await post({ agentId: AGENT, kind: 'call', targetId: CALL });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('no_transcript');
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('is refused below team leader', async () => {
    as('agent');
    expect(
      (await post({ agentId: AGENT, kind: 'chat', targetId: CHAT })).status
    ).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});
