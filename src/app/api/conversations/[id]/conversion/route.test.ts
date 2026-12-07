import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  notSalesChat: vi.fn(),
  runConversionCheck: vi.fn(),
  readScores: vi.fn(),
  hasOpenAiKey: vi.fn(),
  configured: true,
  limitFail: null as string | null,
  limits: [] as string[],
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn((key: string) => {
    mocks.limits.push(key);
    return { success: !mocks.limitFail || !key.startsWith(mocks.limitFail) };
  }),
  rateLimitResponse: vi.fn(() =>
    Response.json({ error: 'slow down' }, { status: 429 })
  ),
  RATE_LIMITS: { conversionCheck: {}, conversionCheckAccount: {} },
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/ai/not-sales-chat', () => ({
  notSalesChat: mocks.notSalesChat,
}));
vi.mock('@/lib/conversion/client', () => ({
  conversionServerConfig: () =>
    mocks.configured ? { url: 'http://x', token: 't' } : null,
}));
vi.mock('@/lib/conversion/server', async (orig) => {
  const real = await orig<typeof import('@/lib/conversion/server')>();
  return {
    ...real,
    runConversionCheck: mocks.runConversionCheck,
    readScores: mocks.readScores,
    hasOpenAiKey: mocks.hasOpenAiKey,
  };
});

import { ConversionError } from '@/lib/conversion/server';
import { AiError } from '@/lib/ai/types';
import { GET, POST } from './route';

const ACCOUNT = 'acct-1';
const CONV = '11111111-2222-4333-8444-555555555555';
const ROW = {
  id: CONV,
  account_id: ACCOUNT,
  contact_id: 'contact-1',
  chat_sub_tag_id: null,
  personal_owner_id: null,
  inbox_department: 'sales',
};

type Result = { data: unknown; error: unknown };

/** The caller's RLS client: one result per table. */
function rlsClient(results: Record<string, Result>) {
  const reads: string[] = [];
  return {
    reads,
    results,
    from(table: string) {
      reads.push(table);
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit', 'in']) b[m] = () => b;
      const take = () =>
        Promise.resolve(results[table] ?? { data: null, error: null });
      b.maybeSingle = take;
      b.then = (res: (r: Result) => unknown, rej: (e: unknown) => unknown) =>
        take().then(res, rej);
      return b;
    },
  };
}

function setup({
  conversation = ROW as unknown,
  enabled = true,
}: { conversation?: unknown; enabled?: boolean } = {}) {
  const db = rlsClient({
    conversations: { data: conversation, error: null },
    conversion_settings: {
      data: enabled ? { enabled: true } : null,
      error: null,
    },
  });
  mocks.requireRole.mockResolvedValue({
    supabase: db,
    accountId: ACCOUNT,
    userId: 'user-1',
    role: 'agent',
  });
  return db;
}

const ctx = (id = CONV) => ({ params: Promise.resolve({ id }) });
const post = (id = CONV) =>
  POST(
    new Request(`http://x/api/conversations/${id}/conversion`, {
      method: 'POST',
    }),
    ctx(id)
  );

const SCORE = {
  id: 'score-1',
  createdAt: '2026-12-01T00:00:00Z',
  requestedBy: { id: 'user-1', name: 'Agent' },
  modelPercent: 40,
  taamulPercent: 50,
  band: 'medium',
  turns: [],
  factors: [],
  model: 'deepmost-0.5.2',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.configured = true;
  mocks.limitFail = null;
  mocks.limits = [];
  mocks.notSalesChat.mockResolvedValue(null);
  mocks.loadAiConfig.mockResolvedValue({
    accountId: ACCOUNT,
    provider: 'openai',
    apiKey: 'sk-chat',
    embeddingsApiKey: null,
  });
  mocks.runConversionCheck.mockResolvedValue({ score: SCORE, hidden: false });
  mocks.readScores.mockResolvedValue([SCORE]);
  mocks.hasOpenAiKey.mockResolvedValue(true);
});

describe('POST /api/conversations/[id]/conversion', () => {
  it('needs an agent', async () => {
    setup();
    await post();
    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
  });

  it('runs a check on a visible sales chat and returns the score', async () => {
    const db = setup();
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ score: SCORE, hidden: false });
    expect(db.reads[0]).toBe('conversations');
    const args = mocks.runConversionCheck.mock.calls[0]![0];
    expect(args.openAiApiKey).toBe('sk-chat');
    expect(args.db).toBe(db);
    expect(args.userId).toBe('user-1');
    expect(mocks.limits).toEqual([
      'conversion:user-1',
      'conversion-acct:acct-1',
    ]);
  });

  it('answers 404 for a chat the caller cannot see or from another workspace', async () => {
    setup({ conversation: null });
    expect((await post()).status).toBe(404);
    setup({ conversation: { ...ROW, account_id: 'other' } });
    expect((await post()).status).toBe(404);
    expect(mocks.runConversionCheck).not.toHaveBeenCalled();
  });

  it('says when the stored result depends on a case the caller cannot read', async () => {
    setup();
    mocks.runConversionCheck.mockResolvedValue({ score: null, hidden: true });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ score: null, hidden: true });
  });

  it('rejects a bad id before reading anything', async () => {
    const db = setup();
    expect((await post('not-a-uuid')).status).toBe(400);
    expect(db.reads).toEqual([]);
  });

  it('never scores a personal chat', async () => {
    setup({ conversation: { ...ROW, personal_owner_id: 'owner-1' } });
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('personal_chat');
    expect(mocks.runConversionCheck).not.toHaveBeenCalled();
  });

  it('refuses an HR chat', async () => {
    setup();
    mocks.notSalesChat.mockResolvedValue('This is an HR chat.');
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_sales_chat');
  });

  it('maps the run’s own not_sales_chat refusal (an HR line) to 409', async () => {
    setup();
    mocks.runConversionCheck.mockRejectedValue(
      new ConversionError('not_sales_chat', 409)
    );
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_sales_chat');
  });

  it('answers 403 conversion_disabled while the switch is off', async () => {
    setup({ enabled: false });
    const res = await post();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('conversion_disabled');
    expect(mocks.loadAiConfig).not.toHaveBeenCalled();
  });

  it('answers 503 when the sidecar is not set up', async () => {
    setup();
    mocks.configured = false;
    const res = await post();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('conversion_not_configured');
  });

  it('answers 409 no_openai_key without an OpenAI key', async () => {
    setup();
    mocks.loadAiConfig.mockResolvedValue({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      embeddingsApiKey: null,
    });
    let res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('no_openai_key');
    mocks.loadAiConfig.mockResolvedValue(null);
    res = await post();
    expect((await res.json()).code).toBe('no_openai_key');
  });

  it('uses the embeddings key when the chat provider is not OpenAI', async () => {
    setup();
    mocks.loadAiConfig.mockResolvedValue({
      provider: 'anthropic',
      apiKey: 'sk-ant',
      embeddingsApiKey: 'sk-embed',
    });
    expect((await post()).status).toBe(200);
    expect(mocks.runConversionCheck.mock.calls[0]![0].openAiApiKey).toBe(
      'sk-embed'
    );
  });

  it('rate limits per person before reading the chat, and per workspace', async () => {
    const db = setup();
    mocks.limitFail = 'conversion:';
    expect((await post()).status).toBe(429);
    expect(db.reads).toEqual([]);
    mocks.limitFail = 'conversion-acct:';
    expect((await post()).status).toBe(429);
    expect(mocks.runConversionCheck).not.toHaveBeenCalled();
  });

  it('answers the check’s own refusals', async () => {
    setup();
    mocks.runConversionCheck.mockRejectedValue(
      new ConversionError('conversion_busy', 503)
    );
    let res = await post();
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe('conversion_busy');
    mocks.runConversionCheck.mockRejectedValue(
      new AiError('basis', { code: 'transfer_basis_required', status: 451 })
    );
    res = await post();
    expect(res.status).toBe(451);
    expect((await res.json()).code).toBe('transfer_basis_required');
  });
});

describe('GET /api/conversations/[id]/conversion', () => {
  it('lets a viewer read the status and history of a visible chat', async () => {
    setup();
    const res = await GET(new Request('http://x'), ctx());
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: {
        enabled: true,
        configured: true,
        openAiKey: true,
        personal: false,
        notSales: false,
      },
      latest: SCORE,
      history: [SCORE],
    });
  });

  it('reports a chat whose messages came in on an HR line as not a sales chat', async () => {
    const db = setup();
    db.results.messages = {
      data: [{ channel_id: null }, { channel_id: 'hr-line' }],
      error: null,
    };
    mocks.notSalesChat.mockImplementation(
      async (_db: unknown, a: { inboundChannelId: string | null }) =>
        a.inboundChannelId === 'hr-line' ? 'on an HR line' : null
    );
    const body = await (await GET(new Request('http://x'), ctx())).json();
    expect(body.status.notSales).toBe(true);
    expect(mocks.notSalesChat).toHaveBeenCalledTimes(2);
  });

  it('says a personal chat is personal and reads no scores', async () => {
    setup({ conversation: { ...ROW, personal_owner_id: 'owner-1' } });
    const body = await (await GET(new Request('http://x'), ctx())).json();
    expect(body.status.personal).toBe(true);
    expect(body.history).toEqual([]);
    expect(mocks.readScores).not.toHaveBeenCalled();
  });

  it('answers 404 for a chat the caller cannot see', async () => {
    setup({ conversation: null });
    expect((await GET(new Request('http://x'), ctx())).status).toBe(404);
  });
});
