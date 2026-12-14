import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AiError, type AiConfig } from './types';

// runOwnerDrafts (432): the AI and the chat checks are mocked at their
// module boundary; the database is a fake that records every write.

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  loadCampaignContext: vi.fn(),
  simulateBotReply: vi.fn(),
  sales: vi.fn(),
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({
  buildConversationContext: h.buildConversationContext,
}));
vi.mock('./auto-reply', () => ({
  loadCampaignContext: h.loadCampaignContext,
}));
vi.mock('./simulate', () => ({ simulateBotReply: h.simulateBotReply }));
vi.mock('./not-sales-chat', () => ({
  salesChatOnce: () => h.sales,
}));

import { OWNER_DRAFT_OUTCOMES, runOwnerDrafts } from './owner-drafts';

const CUSTOMER_TEXT = 'My passport number is X1234567, what are the fees?';
const DRAFT = 'The fee is AED 1,500. Shall I start the application?';

const USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };

function candidate(n: number) {
  return {
    conversation_id: `conv-${n}`,
    contact_id: `contact-${n}`,
    owner_id: `owner-${n}`,
    channel_id: 'channel-1',
    last_customer_message_id: `msg-${n}`,
    last_customer_at: '2026-12-14T10:00:00Z',
    waiting_since: '2026-12-14T09:30:00Z',
  };
}

function makeDb(
  opts: {
    candidates?: ReturnType<typeof candidate>[];
    store?: string;
    campaignBroadcastId?: string | null;
  } = {}
) {
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  const rpcs: { name: string; args: Record<string, unknown> }[] = [];
  const db = {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        not: () =>
          Promise.resolve({ data: [{ account_id: 'acct-1' }], error: null }),
        maybeSingle: () =>
          Promise.resolve({
            data:
              table === 'contacts'
                ? { name: 'Sara', phone: '+971500000000' }
                : {
                    campaign_broadcast_id: opts.campaignBroadcastId ?? null,
                  },
            error: null,
          }),
        insert: (row: Record<string, unknown>) => {
          inserts.push({ table, row });
          return Promise.resolve({ error: null });
        },
      };
      return chain;
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcs.push({ name, args });
      if (name === 'ai_owner_draft_candidates') {
        return Promise.resolve({
          data: opts.candidates ?? [candidate(1)],
          error: null,
        });
      }
      return Promise.resolve({ data: opts.store ?? 'stored', error: null });
    },
  };
  const rows = (table: string) =>
    inserts.filter((i) => i.table === table).map((i) => i.row);
  const stores = () => rpcs.filter((r) => r.name === 'ai_owner_draft_store');
  return { db: db as unknown as SupabaseClient, rows, rpcs, stores };
}

const config = {
  provider: 'openai',
  model: 'gpt-m',
  ownerDraftMinutes: 30,
} as AiConfig;

let logs: string[];

beforeEach(() => {
  vi.clearAllMocks();
  h.loadAiConfig.mockResolvedValue(config);
  h.buildConversationContext.mockResolvedValue([
    { role: 'assistant', content: 'Hello, how can I help?' },
    { role: 'user', content: CUSTOMER_TEXT },
  ]);
  h.loadCampaignContext.mockResolvedValue(null);
  h.sales.mockResolvedValue({ personal: false, notSales: null, error: null });
  h.simulateBotReply.mockResolvedValue({
    kind: 'model',
    reply: DRAFT,
    handoff: false,
    handoffReason: null,
    usage: USAGE,
    excerpts: 1,
  });
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(JSON.stringify(args.map((a) => String(a) + JSON.stringify(a))));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  // No customer text, and no draft, in any log line.
  for (const line of logs) {
    expect(line).not.toContain('X1234567');
    expect(line).not.toContain('AED 1,500');
  }
});

describe('runOwnerDrafts', () => {
  it('starts no further candidate once the run budget is used up', async () => {
    const t = makeDb({
      candidates: [candidate(1), candidate(2), candidate(3)],
    });
    let clock = Date.parse('2026-12-14T10:30:00Z');
    // The first draft takes longer than the whole budget.
    const rpc = t.db.rpc.bind(t.db);
    t.db.rpc = ((name: string, args: Record<string, unknown>) => {
      if (name === 'ai_owner_draft_store') clock += 61_000;
      return rpc(name, args);
    }) as typeof t.db.rpc;
    const out = await runOwnerDrafts(t.db, {
      now: () => new Date(clock),
      runBudgetMs: 60_000,
    });
    expect(out).toMatchObject({ candidates: 1, drafted: 1 });
    expect(t.rows('ai_reply_events')).toHaveLength(1);
    expect(t.stores()).toHaveLength(1);
  });

  it('stores the draft, rings the owner once and records one event', async () => {
    const t = makeDb();
    const out = await runOwnerDrafts(t.db, {
      now: () => new Date('2026-12-14T10:30:00Z'),
    });
    expect(out).toEqual({
      accounts: 1,
      candidates: 1,
      drafted: 1,
      skipped: 0,
      failed: 0,
    });
    expect(t.rpcs[0]).toEqual({
      name: 'ai_owner_draft_candidates',
      args: {
        p_account_id: 'acct-1',
        p_now: '2026-12-14T10:30:00.000Z',
        p_wait_minutes: 30,
        p_limit: 10,
      },
    });
    expect(t.stores()).toEqual([
      {
        name: 'ai_owner_draft_store',
        args: {
          p_conversation_id: 'conv-1',
          p_owner_id: 'owner-1',
          p_customer_message_id: 'msg-1',
          p_draft: DRAFT,
        },
      },
    ]);
    expect(t.rows('notifications')).toEqual([
      {
        account_id: 'acct-1',
        user_id: 'owner-1',
        type: 'ai_owner_draft',
        conversation_id: 'conv-1',
        contact_id: 'contact-1',
        actor_user_id: null,
        title: 'The AI drafted a reply for Sara',
        body: 'Sara has waited over 30 minutes. Open the chat to send, edit or discard the draft.',
      },
    ]);
    expect(t.rows('ai_reply_events')).toEqual([
      {
        account_id: 'acct-1',
        conversation_id: 'conv-1',
        outcome: 'owner_draft_written',
        detail: 'stored',
      },
    ]);
  });

  it("logs usage as mode 'owner_draft' and asks the model with purpose 'owner_draft'", async () => {
    const t = makeDb();
    await runOwnerDrafts(t.db);
    expect(h.simulateBotReply).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'owner_draft', campaign: null })
    );
    expect(t.rows('ai_usage_log')).toEqual([
      expect.objectContaining({
        account_id: 'acct-1',
        conversation_id: 'conv-1',
        mode: 'owner_draft',
        model: 'gpt-m',
        total_tokens: 15,
      }),
    ]);
  });

  it('logs each routed generation, and passes the campaign the chat replies to', async () => {
    h.loadCampaignContext.mockResolvedValue({ name: 'Spring', body: null });
    h.simulateBotReply.mockResolvedValue({
      kind: 'gate',
      reply: '',
      handoff: true,
      handoffReason: 'no_knowledge',
      detail: 'best similarity 0.20 < 0.50',
      routing: {
        generations: [{ model: 'gpt-small', usage: USAGE }],
      },
    });
    const t = makeDb({ campaignBroadcastId: 'bc-1' });
    await runOwnerDrafts(t.db);
    expect(h.loadCampaignContext).toHaveBeenCalledWith(t.db, 'acct-1', 'bc-1');
    expect(h.simulateBotReply).toHaveBeenCalledWith(
      expect.objectContaining({ campaign: { name: 'Spring', body: null } })
    );
    expect(t.rows('ai_usage_log')).toEqual([
      expect.objectContaining({ mode: 'owner_draft', model: 'gpt-small' }),
    ]);
  });

  it("drafts the bot's own sensitive-data warning", async () => {
    h.simulateBotReply.mockResolvedValue({
      kind: 'sensitive',
      reply: 'Please do not send card numbers here.',
      handoff: false,
      handoffReason: null,
    });
    const t = makeDb();
    expect((await runOwnerDrafts(t.db)).drafted).toBe(1);
    expect(t.stores()[0].args.p_draft).toBe(
      'Please do not send card numbers here.'
    );
  });

  describe('each skip records one event, and rings nobody', () => {
    it.each([
      [
        'a gate hand-off',
        () =>
          h.simulateBotReply.mockResolvedValue({
            kind: 'gate',
            reply: 'A colleague will take over.',
            handoff: true,
            handoffReason: 'keyword',
            detail: 'passport',
          }),
        'handoff: keyword',
      ],
      [
        'a model hand-off',
        () =>
          h.simulateBotReply.mockResolvedValue({
            kind: 'model',
            reply: DRAFT,
            handoff: true,
            handoffReason: 'model',
            usage: USAGE,
            excerpts: 0,
          }),
        'handoff: model',
      ],
      [
        'a personal chat',
        () =>
          h.sales.mockResolvedValue({
            personal: true,
            notSales: null,
            error: null,
          }),
        'personal_chat',
      ],
      [
        'an HR chat',
        () =>
          h.sales.mockResolvedValue({
            personal: false,
            notSales: 'This is an HR chat.',
            error: null,
          }),
        'not_sales: This is an HR chat.',
      ],
      [
        'a transcript ending on our side (a photo waits)',
        () =>
          h.buildConversationContext.mockResolvedValue([
            { role: 'user', content: CUSTOMER_TEXT },
            { role: 'assistant', content: 'Sure.' },
          ]),
        'nothing_to_answer',
      ],
      [
        'an empty transcript',
        () => h.buildConversationContext.mockResolvedValue([]),
        'nothing_to_answer',
      ],
    ])('%s: no store', async (_name, arrange, detail) => {
      arrange();
      const t = makeDb();
      const out = await runOwnerDrafts(t.db);
      expect(out).toMatchObject({ drafted: 0, skipped: 1, failed: 0 });
      expect(t.stores()).toEqual([]);
      expect(t.rows('notifications')).toEqual([]);
      expect(t.rows('ai_reply_events')).toEqual([
        expect.objectContaining({ outcome: 'owner_draft_skipped', detail }),
      ]);
    });

    it.each(['answered', 'reassigned', 'draft_exists', 'gone', 'too_long'])(
      "a store answer of '%s': no bell",
      async (answer) => {
        const t = makeDb({ store: answer });
        const out = await runOwnerDrafts(t.db);
        expect(out).toMatchObject({ drafted: 0, skipped: 1 });
        expect(t.rows('notifications')).toEqual([]);
        expect(t.rows('ai_reply_events')).toEqual([
          expect.objectContaining({
            outcome: 'owner_draft_skipped',
            detail: answer,
          }),
        ]);
      }
    );
  });

  it('a sales check that cannot be read fails the candidate, with no model call', async () => {
    h.sales.mockResolvedValue({
      personal: false,
      notSales: null,
      error: 'HR chat lookup: timeout',
    });
    const t = makeDb();
    expect((await runOwnerDrafts(t.db)).failed).toBe(1);
    expect(h.simulateBotReply).not.toHaveBeenCalled();
    expect(t.rows('ai_reply_events')).toEqual([
      expect.objectContaining({
        outcome: 'owner_draft_failed',
        detail: 'sales check: HR chat lookup: timeout',
      }),
    ]);
  });

  it("a model error records 'owner_draft_failed' and logs the billed usage", async () => {
    h.simulateBotReply.mockRejectedValue(
      new AiError('The provider cut the answer off.', {
        code: 'truncated',
        status: 502,
        usage: USAGE,
      })
    );
    const t = makeDb();
    const out = await runOwnerDrafts(t.db);
    expect(out).toMatchObject({ drafted: 0, skipped: 0, failed: 1 });
    expect(t.stores()).toEqual([]);
    expect(t.rows('ai_reply_events')).toEqual([
      {
        account_id: 'acct-1',
        conversation_id: 'conv-1',
        outcome: 'owner_draft_failed',
        detail: 'The provider cut the answer off.',
      },
    ]);
    expect(t.rows('ai_usage_log')).toEqual([
      expect.objectContaining({ mode: 'owner_draft', total_tokens: 15 }),
    ]);
  });

  it('skips an account whose AI is inactive, without reading candidates', async () => {
    h.loadAiConfig.mockResolvedValue(null);
    const t = makeDb();
    expect(await runOwnerDrafts(t.db)).toEqual({
      accounts: 0,
      candidates: 0,
      drafted: 0,
      skipped: 0,
      failed: 0,
    });
    expect(t.rpcs).toEqual([]);
  });

  it('one candidate throwing does not stop the next, and each gets one event', async () => {
    h.buildConversationContext
      .mockRejectedValueOnce(new Error('messages read: timeout'))
      .mockResolvedValueOnce([{ role: 'user', content: CUSTOMER_TEXT }]);
    const t = makeDb({ candidates: [candidate(1), candidate(2)] });
    const out = await runOwnerDrafts(t.db);
    expect(out).toMatchObject({ candidates: 2, drafted: 1, failed: 1 });
    expect(t.rows('ai_reply_events')).toEqual([
      expect.objectContaining({
        conversation_id: 'conv-1',
        outcome: 'owner_draft_failed',
        detail: 'messages read: timeout',
      }),
      expect.objectContaining({
        conversation_id: 'conv-2',
        outcome: 'owner_draft_written',
      }),
    ]);
  });

  it('no event detail holds customer text or the draft', async () => {
    const t = makeDb({ candidates: [candidate(1), candidate(2)] });
    h.simulateBotReply
      .mockResolvedValueOnce({
        kind: 'gate',
        reply: '',
        handoff: true,
        handoffReason: 'keyword',
        detail: 'X1234567',
      })
      .mockRejectedValueOnce(new Error('provider down'));
    await runOwnerDrafts(t.db);
    const details = t.rows('ai_reply_events').map((r) => String(r.detail));
    expect(details).toHaveLength(2);
    for (const d of details) {
      expect(d).not.toContain('X1234567');
      expect(d).not.toContain('AED 1,500');
    }
    for (const r of t.rows('ai_reply_events')) {
      expect(OWNER_DRAFT_OUTCOMES).toContain(r.outcome);
    }
  });
});
