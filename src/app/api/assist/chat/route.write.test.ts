import { beforeEach, describe, expect, it, vi } from 'vitest';

const U = '11111111-1111-4111-8111-111111111111';
const A = '22222222-2222-4222-8222-222222222222';
const P = '33333333-3333-4333-8333-333333333333';

const m = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  assertAiTransfer: vi.fn(),
  runAssistant: vi.fn(),
  logAiUsage: vi.fn(),
  check: vi.fn(),
  noteHandler: vi.fn(),
  row: null as unknown,
}));

const admin = {
  from: () => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.maybeSingle = async () => ({ data: m.row, error: null });
    return chain;
  },
};

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: m.requireRole,
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => admin }));
vi.mock('@/lib/memory/server', () => ({
  staffMemoryDeps: () => ({ memory: {}, vault: null }),
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: m.loadAiConfig }));
vi.mock('@/lib/ai/usage', () => ({ logAiUsage: m.logAiUsage }));
vi.mock('@/lib/privacy/ai-transfer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/privacy/ai-transfer')>()),
  assertAiTransfer: m.assertAiTransfer,
}));
vi.mock('@/lib/assist/run', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/assist/run')>()),
  runAssistant: m.runAssistant,
}));
vi.mock('@/lib/assist/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/assist/guard')>()),
  AssistGuard: class {
    check = m.check;
    recordExecution = vi.fn(async () => {});
    cancelPending = vi.fn(async () => {});
  },
}));
vi.mock('@/lib/assist/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/assist/tools')>()),
  createAssistantToolHandlers: () => ({ add_contact_note: m.noteHandler }),
}));

import { POST } from './route';

const post = (body: unknown) =>
  POST(
    new Request('http://x/api/assist/chat', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

const row = (over: Record<string, unknown> = {}) => ({
  tool: 'add_contact_note',
  args: { contactId: 'c', note: 'prefers calls after 5pm' },
  user_id: U,
  account_id: A,
  status: 'confirmed',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.row = row();
  m.requireRole.mockResolvedValue({
    supabase: {},
    userId: U,
    accountId: A,
    role: 'agent',
    salesRestricted: false,
  });
  m.loadAiConfig.mockResolvedValue({
    accountId: A,
    provider: 'openai',
    model: 'g',
    apiKey: 'k',
  });
  m.assertAiTransfer.mockResolvedValue(undefined);
  m.check.mockResolvedValue({
    kind: 'ALLOW',
    reason: 'CONFIRMED',
    risk: 'WRITE',
    callId: 1,
  });
  m.noteHandler.mockResolvedValue({ added: true });
});

describe('a write waiting for a person', () => {
  it('runs supervised and hands the prompt to the person, not the model', async () => {
    m.check.mockResolvedValue({
      kind: 'NEEDS_CONFIRMATION',
      pendingId: P,
      humanPrompt:
        'Tool: Add a note\nReply CONFIRM abcdef0123456789abcd to allow it once',
      risk: 'WRITE',
    });
    m.runAssistant.mockImplementation(async (o) => {
      const r = await o.router.execute(o.ctx, {
        tool: 'add_contact_note',
        args: { contactId: 'c', note: 'n' },
      });
      return {
        answer: 'wait',
        stoppedBy: 'needs_confirmation',
        calls: [{ tool: 'add_contact_note', status: r.status }],
        usage: null,
        pending: { pendingId: P, tool: 'add_contact_note' },
      };
    });
    const res = await post({ message: 'add a note' });
    const body = await res.json();
    expect(m.runAssistant.mock.calls[0][0].ctx.mode).toBe('supervised');
    expect(body.stoppedBy).toBe('needs_confirmation');
    expect(body.pending).toEqual({
      id: P,
      prompt: expect.stringContaining('CONFIRM abcdef0123456789abcd'),
    });
    expect(m.noteHandler).not.toHaveBeenCalled();
  });
});

describe('resume', () => {
  it('runs exactly the confirmed call, with the pending id, once', async () => {
    const res = await post({ resume: { pendingId: P } });
    expect(res.status).toBe(200);
    expect(m.runAssistant).not.toHaveBeenCalled(); // no model
    expect(m.check).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: U,
        workspaceId: A,
        mode: 'supervised',
      }),
      { tool: 'add_contact_note', args: row().args, pendingId: P },
      expect.anything()
    );
    expect(m.noteHandler).toHaveBeenCalledTimes(1);
    expect(m.noteHandler.mock.calls[0][0]).toEqual(row().args);
  });

  it("answers 404 for someone else's pending action or a missing one", async () => {
    m.row = row({ user_id: '99999999-9999-4999-8999-999999999999' });
    expect((await post({ resume: { pendingId: P } })).status).toBe(404);
    m.row = row({ account_id: '99999999-9999-4999-8999-999999999999' });
    expect((await post({ resume: { pendingId: P } })).status).toBe(404);
    m.row = null;
    expect((await post({ resume: { pendingId: P } })).status).toBe(404);
    expect(m.noteHandler).not.toHaveBeenCalled();
  });

  it('refuses an unconfirmed, expired or already used action without running it', async () => {
    for (const status of ['pending', 'denied', 'consumed']) {
      m.row = row({ status });
      const res = await post({ resume: { pendingId: P } });
      expect(res.status, status).toBe(409);
      expect((await res.json()).code).toBe('not_confirmed');
    }
    m.row = row({ status: 'expired' });
    expect((await (await post({ resume: { pendingId: P } })).json()).code).toBe(
      'expired'
    );
    expect(m.noteHandler).not.toHaveBeenCalled();
  });

  it('only resumes a WRITE tool', async () => {
    m.row = row({ tool: 'get_contact' });
    const res = await post({ resume: { pendingId: P } });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_confirmable');
  });

  it('turns a guard refusal into 409 and a handler failure into 422', async () => {
    m.check.mockResolvedValue({ kind: 'DENY', reason: 'ACTION_MISMATCH' });
    expect((await post({ resume: { pendingId: P } })).status).toBe(409);
    expect(m.noteHandler).not.toHaveBeenCalled();
    m.check.mockResolvedValue({
      kind: 'ALLOW',
      reason: 'CONFIRMED',
      risk: 'WRITE',
      callId: 1,
    });
    m.noteHandler.mockRejectedValue(new Error('contact not found'));
    const res = await post({ resume: { pendingId: P } });
    expect(res.status).toBe(422);
  });

  it('rejects a bad id and keeps a restricted department out', async () => {
    expect((await post({ resume: { pendingId: 'nope' } })).status).toBe(400);
    m.requireRole.mockResolvedValue({ salesRestricted: true });
    expect((await post({ resume: { pendingId: P } })).status).toBe(403);
  });
});
