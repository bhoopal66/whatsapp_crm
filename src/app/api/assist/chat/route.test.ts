import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  admin: {} as unknown,
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  assertAiTransfer: vi.fn(),
  runAssistant: vi.fn(),
  logAiUsage: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  requireRole: m.requireRole,
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => m.admin }));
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

import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account';
import { AiError } from '@/lib/ai/types';
import { POST } from './route';

const post = (body: unknown) =>
  POST(
    new Request('http://x/api/assist/chat', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  m.requireRole.mockResolvedValue({
    supabase: {},
    userId: 'u',
    accountId: 'a',
    role: 'agent',
    salesRestricted: false,
  });
  m.loadAiConfig.mockResolvedValue({
    accountId: 'a',
    provider: 'openai',
    model: 'gpt',
    apiKey: 'k',
  });
  m.assertAiTransfer.mockResolvedValue(undefined);
  m.runAssistant.mockResolvedValue({
    answer: 'Submitted',
    stoppedBy: 'answer',
    steps: 2,
    calls: [{ tool: 'get_case_status', status: 'ok' }],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  });
});

describe('POST /api/assist/chat', () => {
  it('answers and logs the spend as mode assistant', async () => {
    const res = await post({ message: 'where is TC-1?' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      answer: 'Submitted',
      stoppedBy: 'answer',
      calls: [{ tool: 'get_case_status', status: 'ok' }],
    });
    expect(m.logAiUsage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode: 'assistant', accountId: 'a' })
    );
    // The run is bound to the caller and the workspace.
    expect(m.runAssistant.mock.calls[0][0].ctx).toMatchObject({
      userId: 'u',
      workspaceId: 'a',
    });
    // The eight read tools and the one write tool are offered.
    expect(
      m.runAssistant.mock.calls[0][0].tools.map((t: { name: string }) => t.name)
    ).toEqual([
      'search_contacts',
      'get_contact',
      'get_case_status',
      'list_missing_documents',
      'list_my_tasks',
      'get_chat_summary',
      'search_knowledge',
      'search_notes',
      'add_contact_note',
    ]);
  });

  it.each([
    ['not json', 'nope'],
    ['no message', {}],
    ['blank message', { message: '   ' }],
    ['too long', { message: 'x'.repeat(2001) }],
    [
      'bad history',
      { message: 'hi', history: [{ role: 'system', text: 'x' }] },
    ],
    [
      'long history',
      { message: 'hi', history: Array(11).fill({ role: 'user', text: 'x' }) },
    ],
  ])('refuses %s', async (_n, body) => {
    expect((await post(body)).status).toBe(400);
    expect(m.runAssistant).not.toHaveBeenCalled();
  });

  it('says so when AI is not set up', async () => {
    m.loadAiConfig.mockResolvedValue(null);
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('ai_not_configured');
  });

  it('stops before the model when the privacy register refuses', async () => {
    m.assertAiTransfer.mockRejectedValue(
      new AiError('needs a basis', { code: 'transfer_refused', status: 451 })
    );
    const res = await post({ message: 'hi' });
    expect(res.status).toBe(451);
    expect(m.runAssistant).not.toHaveBeenCalled();
  });

  it('maps a provider failure to its status', async () => {
    m.runAssistant.mockRejectedValue(
      new AiError('rate', { code: 'rate_limited', status: 502 })
    );
    expect((await post({ message: 'hi' })).status).toBe(502);
  });

  it('keeps a restricted department out', async () => {
    m.requireRole.mockResolvedValue({ salesRestricted: true });
    expect((await post({ message: 'hi' })).status).toBe(403);
  });

  it('answers 401 and 403 from the role check', async () => {
    m.requireRole.mockRejectedValue(new UnauthorizedError());
    expect((await post({ message: 'hi' })).status).toBe(401);
    m.requireRole.mockRejectedValue(new ForbiddenError('no'));
    expect((await post({ message: 'hi' })).status).toBe(403);
  });
});
