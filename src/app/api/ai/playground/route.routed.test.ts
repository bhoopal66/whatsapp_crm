import { beforeEach, describe, expect, it, vi } from 'vitest';

// POST /api/ai/playground with model routing: every routed generation is
// logged under the model that ran it, a gate reached after one included.

const mocks = vi.hoisted(() => ({
  simulateBotReply: vi.fn(),
  logAiUsage: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async () => ({
    supabase: {},
    accountId: 'account-1',
    userId: 'user-1',
    role: 'agent',
  })),
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}));
vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: vi.fn(async () => ({ provider: 'deepseek', model: 'acct' })),
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/ai/simulate', () => ({
  simulateBotReply: mocks.simulateBotReply,
}));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: mocks.logAiUsage,
  logFailedAiUsage: vi.fn(),
}));

import { POST } from './route';

const usage = (n: number) => ({ inputTokens: n, outputTokens: 1 });
const routing = {
  tier: 'small',
  model: 'large-m',
  source: 'judged',
  escalated: true,
  generations: [
    { model: 'small-m', usage: usage(10) },
    { model: 'large-m', usage: usage(20) },
  ],
};

function post() {
  return POST(
    new Request('http://localhost/api/ai/playground', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
    })
  );
}

const logged = () =>
  mocks.logAiUsage.mock.calls.map(([, a]) => [a.model, a.usage]);

describe('POST /api/ai/playground (routed)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.logAiUsage.mockResolvedValue(undefined);
  });

  it('logs the generations behind a gate reached after the model ran', async () => {
    mocks.simulateBotReply.mockResolvedValue({
      kind: 'gate',
      reply: 'A colleague will reply.',
      handoffReason: 'no_knowledge',
      detail: null,
      routing,
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).handoff_reason).toBe('no_knowledge');
    expect(logged()).toEqual([
      ['small-m', usage(10)],
      ['large-m', usage(20)],
    ]);
  });

  it('logs nothing for a gate reached before any model call', async () => {
    mocks.simulateBotReply.mockResolvedValue({
      kind: 'gate',
      reply: 'A colleague will reply.',
      handoffReason: 'keyword',
      detail: 'police',
    });
    expect((await post()).status).toBe(200);
    expect(mocks.logAiUsage).not.toHaveBeenCalled();
  });

  it('logs each routed generation of a model reply under its model', async () => {
    mocks.simulateBotReply.mockResolvedValue({
      kind: 'model',
      reply: 'Hello!',
      handoff: false,
      handoffReason: null,
      usage: usage(20),
      routing,
    });
    expect((await post()).status).toBe(200);
    expect(logged()).toEqual([
      ['small-m', usage(10)],
      ['large-m', usage(20)],
    ]);
  });
});
