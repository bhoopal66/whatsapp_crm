// The call Assistant route: the workspace switch and roles first, the
// call read through the guard (refusals mapped), the model's answer
// turned into a summary and HELD task cards; nothing created here.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  enabled: true,
  execute: vi.fn(),
  hold: vi.fn(),
  generate: vi.fn(),
  config: { provider: 'openai', model: 'm' } as unknown,
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/chat-assist/settings', () => ({
  readChatAssistEnabled: async () => mocks.enabled,
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/pbx/admin', () => ({ pbxServiceDb: () => ({}) }));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: async () => mocks.config }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generate }));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}));
vi.mock('@/lib/call-assist/router', () => ({
  callAssistContext: () => ({ mode: 'supervised' }),
  createCallAssistRouter: () => ({ router: { execute: mocks.execute } }),
  holdCallTasks: mocks.hold,
}));

import { POST } from './route';

const CALL = '44444444-4444-4444-8444-444444444444';
const post = (id = CALL) =>
  POST(
    new Request(`http://x/api/assist/call/${id}`, {
      method: 'POST',
      body: '{"locale":"en"}',
    }),
    {
      params: Promise.resolve({ callId: id }),
    }
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = true;
  mocks.config = { provider: 'openai', model: 'm' };
  mocks.requireRole.mockResolvedValue({
    supabase: {},
    accountId: 'a',
    userId: 'u',
    role: 'agent',
  });
  mocks.execute.mockResolvedValue({
    status: 'ok',
    result: {
      facts: { direction: 'inbound', day: '2026-11-29', talkSeconds: 60 },
      transcript: 'Hi',
    },
  });
  mocks.generate.mockResolvedValue({
    text: '{"summary":"They agreed a call back.","tasks":[{"title":"Call back","dueInDays":1}]}',
    usage: null,
  });
  mocks.hold.mockImplementation(async (_r, _c, tasks: unknown[]) =>
    tasks.map((t) => ({ status: 'pending', ...(t as object) }))
  );
});

describe('POST /api/assist/call/[callId]', () => {
  it('answers a summary and held task cards', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toBe('They agreed a call back.');
    expect(body.cards).toHaveLength(1);
    expect(body.cards[0]).toMatchObject({
      status: 'pending',
      tool: 'call_create_task',
    });
    expect(mocks.execute).toHaveBeenCalledWith(expect.anything(), {
      tool: 'call_read',
      args: { callId: CALL },
    });
  });

  it('is 403 while the Assistant is off, before any read', async () => {
    mocks.enabled = false;
    expect((await post()).status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('maps read refusals, and stops before the model', async () => {
    for (const [message, status] of [
      ['not_found', 404],
      ['refused', 409],
      ['no_transcript', 409],
    ] as const) {
      mocks.execute.mockResolvedValueOnce({ status: 'error', message });
      const res = await post();
      expect(res.status).toBe(status);
      expect((await res.json()).code).toBe(message);
    }
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it('says when AI is not set up', async () => {
    mocks.config = null;
    const res = await post();
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('ai_not_configured');
  });
});
