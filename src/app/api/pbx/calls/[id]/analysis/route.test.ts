// A call's analysis is opened as its transcript is: 404 for a call the
// caller cannot see, 403 below an agent (unless a call reviewer), and a
// saved report only after the access log accepted the read. The
// coaching (the score about our team member) goes to team leaders and
// up and call reviewers only. Running it is the Assistant: off or a
// viewer is refused before any model call.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { createFakeDb, type FakeDb } from '@/lib/pbx/__tests__/fake-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  service: null as unknown,
  generateReply: vi.fn(),
  execute: vi.fn(),
  enabled: vi.fn(),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/pbx/admin', async (orig) => ({
  ...(await orig<typeof import('@/lib/pbx/admin')>()),
  pbxServiceDb: () => mocks.service,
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
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}));

import { POST } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const CALL = '00000000-0000-4000-8000-000000000001';
const HIDDEN = '00000000-0000-4000-8000-000000000002';
const call = (id: string) => ({
  id,
  account_id: A,
  recording_state: 'fetched',
  started_at: '2026-12-06T08:00:00.000Z',
  contact_id: null,
  remote_number: '971501234567',
});
const SAVED = {
  call_id: CALL,
  account_id: A,
  insights: {
    sentiment: { overall: 'positive', summary: 'Keen.' },
    painPoints: ['Slow account opening'],
  },
  coaching: { score: 6, strengths: [], improvements: ['Ask about volumes'] },
  agent_score: 6,
  locale: 'en',
  created_at: '2026-12-06T09:00:00.000Z',
};
const MODEL_ANSWER = JSON.stringify({
  sentiment: { overall: 'mixed', summary: 'Unsure about fees.' },
  painPoints: ['Fees'],
  nextSteps: [{ owner: 'us', action: 'Send the fee schedule', when: null }],
  coaching: { score: 8, strengths: ['Clear'], improvements: [] },
});

let rls: FakeDb;
let service: FakeDb;
let reviewer = false;

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId: 'user-1', role, supabase: rls.db };
  });
}

function setup(
  saved: Record<string, unknown> | null,
  callExtra: Record<string, unknown> = {}
) {
  rls = createFakeDb(
    { calls: [{ ...call(CALL), ...callExtra }] },
    { pbx_sees_all_calls: async () => ({ data: reviewer, error: null }) }
  );
  service = createFakeDb({
    calls: [call(CALL), call(HIDDEN)],
    call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
    call_analyses: saved ? [saved] : [],
    call_access_log: [],
  });
  mocks.service = service.db;
}

const post = (body: unknown = {}, id = CALL) =>
  POST(
    new Request(`https://crm.example.com/api/pbx/calls/${id}/analysis`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );

beforeEach(() => {
  vi.clearAllMocks();
  reviewer = false;
  setup(SAVED);
  as('agent');
  mocks.enabled.mockResolvedValue(true);
  mocks.execute.mockResolvedValue({
    status: 'ok',
    result: {
      facts: { direction: 'inbound', day: '2026-12-06', talkSeconds: 120 },
      transcript: 'We talked about fees.',
    },
  });
  mocks.generateReply.mockResolvedValue({ text: MODEL_ANSWER, usage: {} });
});

describe('reading a saved analysis', () => {
  it('logs the read, then answers the insights, without coaching for an agent', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.analysis.insights.painPoints).toEqual(['Slow account opening']);
    expect(body.analysis.coaching).toBeNull();
    expect(JSON.stringify(body)).not.toContain('volumes');
    expect(service.tables.call_access_log).toEqual([
      expect.objectContaining({ call_id: CALL, action: 'transcript' }),
    ]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it.each(['team_leader', 'admin'] as const)(
    'sends the coaching to a %s',
    async (role) => {
      as(role);
      const body = await (await post()).json();
      expect(body.analysis.coaching.score).toBe(6);
    }
  );

  it('sends the coaching to a call reviewer, even a viewer', async () => {
    reviewer = true;
    setup(SAVED);
    as('viewer');
    const body = await (await post()).json();
    expect(body.analysis.coaching.score).toBe(6);
  });

  it('keeps the coaching from a reviewer on their own call', async () => {
    reviewer = true;
    setup(SAVED, { user_id: 'user-1' });
    as('agent');
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.analysis.coaching).toBeNull();
    expect(JSON.stringify(body)).not.toContain('volumes');
  });

  it("sends the coaching to a reviewer on someone else's call", async () => {
    reviewer = true;
    setup(SAVED, { user_id: 'user-2' });
    as('agent');
    const body = await (await post()).json();
    expect(body.analysis.coaching.score).toBe(6);
  });

  it('sends the coaching to a team leader on their own call', async () => {
    setup(SAVED, { user_id: 'user-1' });
    as('team_leader');
    const body = await (await post()).json();
    expect(body.analysis.coaching.score).toBe(6);
  });

  it('is 404 for a call the caller cannot see, with nothing logged', async () => {
    expect((await post({}, HIDDEN)).status).toBe(404);
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('is 403 for a viewer who is not a reviewer', async () => {
    as('viewer');
    expect((await post()).status).toBe(403);
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('says none, logging nothing, when there is no report', async () => {
    setup(null);
    expect(await (await post()).json()).toEqual({ status: 'none' });
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('sends nothing when the log refuses (not playable)', async () => {
    service.fail('call_access_log', 'insert', {
      code: '55000',
      message: 'This recording is not playable (held, erased or not fetched)',
    });
    const res = await post();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain('Slow');
  });
});

describe('running an analysis', () => {
  it('reads through the router, saves the report with its score, and hides the score from an agent', async () => {
    setup(null);
    const res = await post({ run: true, locale: 'ar' });
    expect(res.status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledWith(expect.anything(), {
      tool: 'call_read',
      args: { callId: CALL },
    });
    expect(mocks.generateReply).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'chat_assist' })
    );
    const [row] = service.tables.call_analyses as Record<string, unknown>[];
    expect(row).toMatchObject({
      call_id: CALL,
      account_id: A,
      agent_score: 8,
      locale: 'ar',
      created_by: 'user-1',
    });
    const body = await res.json();
    expect(body.analysis.insights.painPoints).toEqual(['Fees']);
    expect(body.analysis.coaching).toBeNull();
  });

  it('never reaches the model when the Assistant is off, or for a viewer', async () => {
    mocks.enabled.mockResolvedValue(false);
    const off = await post({ run: true });
    expect(off.status).toBe(403);
    expect((await off.json()).code).toBe('chat_assist_off');
    reviewer = true;
    setup(null);
    as('viewer');
    mocks.enabled.mockResolvedValue(true);
    const viewer = await post({ run: true });
    expect(viewer.status).toBe(403);
    expect((await viewer.json()).code).toBe('chat_assist_role');
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('maps a refused read to 409 and calls no model', async () => {
    mocks.execute.mockResolvedValue({ status: 'error', message: 'refused' });
    const res = await post({ run: true });
    expect(res.status).toBe(409);
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('is 502 and saves nothing when the answer holds nothing usable', async () => {
    setup(null);
    mocks.generateReply.mockResolvedValue({ text: 'sorry', usage: {} });
    const res = await post({ run: true });
    expect(res.status).toBe(502);
    expect(service.tables.call_analyses).toEqual([]);
  });
});
