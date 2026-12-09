// Saving a review: a team leader only, the AI part only with the pass the
// analyse route signed, the signed-in person named as the actor, and the
// database's refusals passed on. Listing: nothing for someone with no
// access.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { signAnalysis } from '@/lib/agent-reviews/signature';
import { parseCallAnalysis } from '@/lib/call-analysis/report';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  adminRpc: vi.fn(),
  userRpc: vi.fn(),
  /** The ids the leader's own client (RLS) shows. */
  visible: new Set<string>(),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => ({ rpc: mocks.adminRpc }),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { adminAction: {} },
}));

import { GET, POST } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const LEADER = '00000000-0000-4000-8000-000000000001';
const AGENT = '00000000-0000-4000-8000-000000000002';
const CALL = '00000000-0000-4000-8000-000000000003';
const ANALYSIS = parseCallAnalysis(
  JSON.stringify({
    painPoints: ['Fees'],
    coaching: { score: 5, strengths: [], improvements: ['Listen'] },
  })
)!;

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return {
      accountId: A,
      userId: LEADER,
      role,
      supabase: {
        rpc: mocks.userRpc,
        from: () => ({
          select: () => ({
            in: async (_: string, ids: string[]) => ({
              data: ids
                .filter((id) => mocks.visible.has(id))
                .map((id) => ({ id })),
              error: null,
            }),
          }),
        }),
      },
    };
  });
}

const post = (body: unknown) =>
  POST(
    new Request('https://crm.example.com/api/agent-reviews', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );
const BASE = {
  agentId: AGENT,
  kind: 'call',
  targetId: CALL,
  reviewerScore: 7,
  notes: ' Good start ',
};
const subject = {
  userId: LEADER,
  accountId: A,
  agentId: AGENT,
  kind: 'call' as const,
  targetId: CALL,
};

beforeEach(() => {
  vi.clearAllMocks();
  as('team_leader');
  mocks.visible = new Set([CALL]);
  mocks.adminRpc.mockResolvedValue({ data: 'review-1', error: null });
});

describe('POST /api/agent-reviews', () => {
  it('saves a review with the leader as actor and the signed AI report', async () => {
    const pass = signAnalysis(subject, ANALYSIS);
    const res = await post({ ...BASE, analysis: ANALYSIS, pass });
    expect(res.status).toBe(201);
    expect(mocks.adminRpc).toHaveBeenCalledWith('agent_review_create', {
      p_actor: LEADER,
      p_account: A,
      p_agent: AGENT,
      p_kind: 'call',
      p_target: CALL,
      p_reviewer_score: 7,
      p_notes: 'Good start',
      p_insights: ANALYSIS.insights,
      p_ai_coaching: ANALYSIS.coaching,
      p_ai_score: 5,
      p_ai_model: null,
    });
  });

  it('saves a review with no AI report', async () => {
    expect((await post(BASE)).status).toBe(201);
    expect(mocks.adminRpc.mock.calls[0][1]).toMatchObject({
      p_insights: null,
      p_ai_score: null,
    });
  });

  it('refuses an AI report whose score was changed, or with no pass', async () => {
    const pass = signAnalysis(subject, ANALYSIS);
    const forged = {
      ...ANALYSIS,
      coaching: { ...ANALYSIS.coaching!, score: 10 },
    };
    const res = await post({ ...BASE, analysis: forged, pass });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('bad_analysis');
    expect((await post({ ...BASE, analysis: ANALYSIS })).status).toBe(400);
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it.each([0, 11, 7.5, '7'])('refuses a score of %s', async (score) => {
    expect((await post({ ...BASE, reviewerScore: score })).status).toBe(400);
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it.each([
    ['quota_reached', 409],
    ['not_team_leader', 403],
    ['not_agents_conversation', 404],
    ['already_reviewed', 409],
    ['recording_unavailable', 409],
    ['transcript_gone', 409],
  ])('passes on the refusal %s', async (message, status) => {
    mocks.adminRpc.mockResolvedValue({
      data: null,
      error: { message, code: 'P0001' },
    });
    const res = await post(BASE);
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(message);
  });

  it('is 404 for a conversation the leader cannot open, before any write', async () => {
    mocks.visible = new Set();
    const res = await post(BASE);
    expect(res.status).toBe(404);
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });

  it('is refused below team leader, before any write', async () => {
    as('agent');
    expect((await post(BASE)).status).toBe(403);
    expect(mocks.adminRpc).not.toHaveBeenCalled();
  });
});

describe('GET /api/agent-reviews', () => {
  it('is 403 for someone with neither review nor view access', async () => {
    as('agent');
    const from = () => ({
      select: () => ({
        eq: () => ({
          order: () => ({ limit: async () => ({ data: [], error: null }) }),
        }),
      }),
    });
    mocks.requireRole.mockResolvedValue({
      accountId: A,
      userId: AGENT,
      role: 'agent',
      supabase: {
        rpc: async (fn: string) =>
          fn === 'agent_review_access'
            ? { data: { can_review: false, sees_all: false }, error: null }
            : { data: [], error: null },
        from,
      },
    });
    expect((await GET()).status).toBe(403);
  });

  it('lists scores and notes, never the AI report columns', async () => {
    const selected: string[] = [];
    mocks.requireRole.mockResolvedValue({
      accountId: A,
      userId: LEADER,
      role: 'team_leader',
      supabase: {
        rpc: async (fn: string) =>
          fn === 'agent_review_access'
            ? { data: { can_review: true, sees_all: false }, error: null }
            : { data: [], error: null },
        from: () => ({
          select: (cols: string) => {
            selected.push(cols);
            return {
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              }),
            };
          },
        }),
      },
    });
    expect((await GET()).status).toBe(200);
    expect(selected[0]).toContain('reviewer_score');
    expect(selected[0]).not.toMatch(/insights|ai_coaching/);
  });
});
