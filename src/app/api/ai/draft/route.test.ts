import { beforeEach, describe, expect, it, vi } from 'vitest';

// POST /api/ai/draft: the thread goes to the model as one transcript
// (lib/ai/draft-prompt), with the campaign the customer answers and, when
// the agent has typed something, that text as what the reply must say.

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  loadAiConfig: vi.fn(),
  generateReply: vi.fn(),
  retrieveKnowledge: vi.fn(),
  knowledgeSources: vi.fn(),
  loadCampaignContext: vi.fn(),
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
  morningBriefEnabled: vi.fn(),
  voiceNoteTexts: vi.fn(),
  calls: [] as unknown[][],
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: { aiDraft: {}, aiDraftAccount: {} },
}));
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: mocks.loadAiConfig }));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => ({}) }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }));
vi.mock('@/lib/ai/knowledge', () => ({
  retrieveKnowledgeScored: async (...args: unknown[]) => {
    const excerpts = (await mocks.retrieveKnowledge(...args)) ?? [];
    return {
      excerpts,
      passages: (excerpts as string[]).map((content, i) => ({
        id: `chunk-${i}`,
        content,
        similarity: null,
      })),
      bestSimilarity: null,
      hasKnowledgeBase: excerpts.length > 0,
    };
  },
}));
vi.mock('@/lib/ai/knowledge-sources', () => ({
  knowledgeSources: mocks.knowledgeSources,
}));
vi.mock('@/lib/ai/auto-reply', () => ({
  loadCampaignContext: mocks.loadCampaignContext,
}));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: mocks.logAiUsage,
  logFailedAiUsage: mocks.logFailedAiUsage,
}));
vi.mock('@/lib/morning-brief/settings', () => ({
  morningBriefEnabled: mocks.morningBriefEnabled,
}));
vi.mock('@/lib/morning-brief/voice-notes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/morning-brief/voice-notes')>()),
  voiceNoteTexts: mocks.voiceNoteTexts,
}));

import { AiError } from '@/lib/ai/types';
import { POST } from './route';

const CONV = 'conv-1';

type Result = { data: unknown; error: unknown };

function fakeClient(results: Record<string, Result>) {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {};
      const take = () =>
        Promise.resolve(results[table] ?? { data: null, error: null });
      for (const method of ['select', 'eq', 'order']) {
        builder[method] = (...args: unknown[]) => {
          mocks.calls.push([table, method, ...args]);
          return builder;
        };
      }
      builder.maybeSingle = take;
      builder.limit = (...args: unknown[]) => {
        mocks.calls.push([table, 'limit', ...args]);
        return take();
      };
      return builder;
    },
  };
}

const ROWS = [
  {
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'What documents do you need?',
    created_at: '2026-11-03T08:05:00Z',
  },
  {
    sender_type: 'agent',
    content_type: 'template',
    content_text: 'Personal loans from 4.99%',
    created_at: '2026-11-03T08:01:00Z',
  },
];

function setup(
  conversation: unknown = {
    id: CONV,
    campaign_broadcast_id: 'bc-1',
    contact: { name: 'Sara' },
  },
  rows: unknown[] = ROWS
) {
  mocks.requireRole.mockResolvedValue({
    supabase: fakeClient({
      conversations: { data: conversation, error: null },
      messages: { data: rows, error: null },
    }),
    accountId: 'account-1',
    userId: 'user-1',
    role: 'agent',
  });
}

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/ai/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

function sentContent(): string {
  const args = mocks.generateReply.mock.calls[0][0];
  expect(args.messages).toHaveLength(1);
  return args.messages[0].content as string;
}

describe('POST /api/ai/draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.calls.length = 0;
    setup();
    mocks.loadAiConfig.mockResolvedValue({
      provider: 'anthropic',
      model: 'm',
      systemPrompt: null,
    });
    mocks.retrieveKnowledge.mockResolvedValue([]);
    mocks.knowledgeSources.mockResolvedValue([]);
    mocks.loadCampaignContext.mockResolvedValue({
      name: 'Loans Nov',
      body: 'Personal loans from 4.99%',
    });
    mocks.generateReply.mockResolvedValue({
      text: 'Hi Sara, we need your salary certificate.',
      handoff: false,
      usage: null,
    });
    mocks.morningBriefEnabled.mockResolvedValue(false);
    mocks.voiceNoteTexts.mockResolvedValue(new Map());
  });

  describe('customer voice notes (453)', () => {
    const VOICE_ROWS = [
      {
        id: 'm-voice',
        sender_type: 'customer',
        content_type: 'audio',
        content_text: null,
        media_url:
          'https://x/storage/v1/object/public/chat-media/account-1/v.ogg',
        created_at: '2026-11-03T08:05:00Z',
      },
      ...ROWS,
    ];

    it('leaves voice notes alone while the morning brief is off', async () => {
      setup(undefined, VOICE_ROWS);
      mocks.voiceNoteTexts.mockResolvedValue(
        new Map([['m-voice', 'I want the loan']])
      );
      const res = await post({ conversation_id: CONV });
      expect(res.status).toBe(200);
      expect(mocks.morningBriefEnabled).toHaveBeenCalledWith({}, 'account-1');
      expect(mocks.voiceNoteTexts).not.toHaveBeenCalled();
      expect(sentContent()).not.toContain('I want the loan');
    });

    it('reads them while it is on, with at most one new transcription', async () => {
      setup(undefined, VOICE_ROWS);
      mocks.morningBriefEnabled.mockResolvedValue(true);
      mocks.voiceNoteTexts.mockResolvedValue(
        new Map([['m-voice', 'I want the loan']])
      );
      const res = await post({ conversation_id: CONV });
      expect(res.status).toBe(200);
      expect(mocks.voiceNoteTexts).toHaveBeenCalledOnce();
      expect(mocks.voiceNoteTexts.mock.calls[0][1]).toMatchObject({
        accountId: 'account-1',
        conversationId: CONV,
        maxNew: 1,
      });
      expect(sentContent()).toContain('I want the loan');
    });

    it('does not read the switch for a thread without a voice note', async () => {
      await post({ conversation_id: CONV });
      expect(mocks.morningBriefEnabled).not.toHaveBeenCalled();
      expect(mocks.voiceNoteTexts).not.toHaveBeenCalled();
    });
  });

  it('drafts from the transcript, the campaign and the customer name', async () => {
    const res = await post({ conversation_id: CONV });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      draft: 'Hi Sara, we need your salary certificate.',
      sources: [],
    });
    const text = sentContent();
    expect(text).toContain('Customer: What documents do you need?');
    expect(text).toContain('(template message) Personal loans from 4.99%');
    expect(text).toContain('"Sara"');
    expect(text).not.toContain('<agent_input>');
    expect(mocks.loadCampaignContext).toHaveBeenCalledWith(
      {},
      'account-1',
      'bc-1'
    );
    const { systemPrompt } = mocks.generateReply.mock.calls[0][0];
    expect(systemPrompt).toContain('Loans Nov');
    expect(mocks.retrieveKnowledge.mock.calls[0][3]).toBe(
      'What documents do you need?'
    );
  });

  it('registers the call as a draft, not a reply, in the transfer register', async () => {
    await post({ conversation_id: CONV });
    expect(mocks.generateReply.mock.calls[0][0].purpose).toBe('draft');
  });

  it('logs the usage of a billed draft that failed, once, and still answers the error', async () => {
    const err = new AiError('cut off', {
      code: 'truncated',
      status: 502,
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    });
    mocks.generateReply.mockRejectedValue(err);
    const res = await post({ conversation_id: CONV });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('truncated');
    expect(mocks.logFailedAiUsage).toHaveBeenCalledTimes(1);
    const [, loggedErr, args] = mocks.logFailedAiUsage.mock.calls[0];
    expect(loggedErr).toBe(err);
    expect(args).toEqual({
      accountId: 'account-1',
      conversationId: CONV,
      mode: 'draft',
      provider: 'anthropic',
      model: 'm',
    });
    expect(mocks.logAiUsage).not.toHaveBeenCalled();
  });

  it('names the documents the draft was grounded in', async () => {
    mocks.retrieveKnowledge.mockResolvedValue(['Salary certificate needed']);
    mocks.knowledgeSources.mockResolvedValue([
      { documentId: 'd1', title: 'Personal loan checklist' },
    ]);
    const body = await (await post({ conversation_id: CONV })).json();
    expect(body.sources).toEqual([
      { documentId: 'd1', title: 'Personal loan checklist' },
    ]);
    // Looked up on the caller's client, for the passages retrieved.
    expect(mocks.knowledgeSources.mock.calls[0][2]).toEqual([
      { id: 'chunk-0', content: 'Salary certificate needed', similarity: null },
    ]);
  });

  it('reads Arabizi as Arabic: a note for the model and search words for the KB', async () => {
    setup(undefined, [
      {
        sender_type: 'customer',
        content_type: 'text',
        content_text: 'abi afta7 7sab tejari, kam el rusoom?',
        created_at: '2026-11-03T08:05:00Z',
      },
    ]);
    await post({ conversation_id: CONV });
    const query = mocks.retrieveKnowledge.mock.calls[0][3] as string;
    expect(query).toContain('abi afta7 7sab');
    expect(query).toContain('account حساب');
    expect(query).toContain('fees رسوم');
    const { systemPrompt } = mocks.generateReply.mock.calls[0][0];
    expect(systemPrompt).toContain('Arabizi');
  });

  it('adds no Arabizi note to an English thread', async () => {
    await post({ conversation_id: CONV });
    const { systemPrompt } = mocks.generateReply.mock.calls[0][0];
    expect(systemPrompt).not.toContain('Arabizi');
    expect(mocks.retrieveKnowledge.mock.calls[0][3]).toBe(
      'What documents do you need?'
    );
  });

  it('writes the reply from what the agent typed', async () => {
    const res = await post({
      conversation_id: CONV,
      typed: '  salary cert and 3 months bank statement ',
    });
    expect(res.status).toBe(200);
    expect(sentContent()).toContain(
      '<agent_input>\nsalary cert and 3 months bank statement\n</agent_input>'
    );
    expect(mocks.retrieveKnowledge.mock.calls[0][3]).toBe(
      'What documents do you need?\nsalary cert and 3 months bank statement'
    );
  });

  it('ignores a typed value that is not a string', async () => {
    await post({ conversation_id: CONV, typed: { evil: true } });
    expect(sentContent()).not.toContain('<agent_input>');
  });

  it('skips the campaign lookup for a thread with no campaign', async () => {
    setup({ id: CONV, campaign_broadcast_id: null, contact: null });
    await post({ conversation_id: CONV });
    expect(mocks.loadCampaignContext).not.toHaveBeenCalled();
  });

  it('refuses an empty thread with nothing typed, without calling the model', async () => {
    setup(undefined, []);
    const res = await post({ conversation_id: CONV });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('no_messages');
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('drafts on an empty thread when the agent typed something', async () => {
    setup(undefined, []);
    const res = await post({ conversation_id: CONV, typed: 'welcome them' });
    expect(res.status).toBe(200);
    expect(sentContent()).toContain('There are no messages');
  });

  it('answers 404 for a conversation the caller cannot see', async () => {
    setup(null);
    const res = await post({ conversation_id: CONV });
    expect(res.status).toBe(404);
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('reads the newest messages, failed sends included for filtering', async () => {
    await post({ conversation_id: CONV });
    expect(mocks.calls).toContainEqual([
      'messages',
      'order',
      'created_at',
      { ascending: false },
    ]);
    expect(mocks.calls).toContainEqual(['messages', 'limit', 20]);
    expect(mocks.calls).toContainEqual([
      'messages',
      'select',
      'id, sender_type, content_type, content_text, media_url, created_at, status',
    ]);
  });
});
