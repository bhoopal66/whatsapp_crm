import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  translateText: vi.fn(),
  assertAiTransfer: vi.fn(),
  reserveAiSpend: vi.fn(),
  refundAiSpend: vi.fn(),
  scoreWithSidecar: vi.fn(),
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
  order: [] as string[],
  adminClient: vi.fn((): unknown => ({})),
  notSalesChat: vi.fn(),
}));

vi.mock('@/lib/ai/translate', () => ({
  translateText: mocks.translateText,
  translationModel: () => 'gpt-small',
}));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: mocks.logAiUsage,
  logFailedAiUsage: mocks.logFailedAiUsage,
}));
vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: () => mocks.adminClient(),
}));
vi.mock('@/lib/ai/spend-cap', () => ({
  reserveAiSpend: mocks.reserveAiSpend,
  refundAiSpend: mocks.refundAiSpend,
}));
vi.mock('@/lib/privacy/ai-transfer', () => ({
  assertAiTransfer: mocks.assertAiTransfer,
}));
vi.mock('@/lib/ai/not-sales-chat', () => ({
  notSalesChat: mocks.notSalesChat,
}));
vi.mock('./client', () => ({ scoreWithSidecar: mocks.scoreWithSidecar }));

import { AiError, type AiConfig } from '@/lib/ai/types';
import {
  CONVERSION_PURPOSE,
  ConversionError,
  englishFor,
  hasOpenAiKey,
  openAiKeyOf,
  runConversionCheck,
} from './server';
import type { TranscriptMessage } from './taamul';

type Result = { data: unknown; error: unknown; count?: number };

/** A supabase-js stand-in: one result per table, every call recorded. */
function fakeDb(results: Record<string, Result>) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  return {
    calls,
    from(table: string) {
      const b: Record<string, unknown> = {};
      const take = () =>
        Promise.resolve(results[table] ?? { data: null, error: null });
      for (const m of [
        'select',
        'eq',
        'order',
        'limit',
        'in',
        'upsert',
        'insert',
      ])
        b[m] = (...args: unknown[]) => {
          calls.push({ table, method: m, args });
          return b;
        };
      b.maybeSingle = take;
      b.single = take;
      b.then = (res: (r: Result) => unknown, rej: (e: unknown) => unknown) =>
        take().then(res, rej);
      return b;
    },
  };
}

const CONFIG = {
  accountId: 'acct',
  provider: 'openai',
  apiKey: 'sk-chat',
  embeddingsApiKey: null,
  model: 'gpt-std',
  modelSmall: 'gpt-small',
} as unknown as AiConfig;

const sha = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex');

function m(
  id: string,
  text: string,
  sender: 'customer' | 'agent' = 'customer'
): TranscriptMessage {
  return {
    id,
    sender_type: sender,
    content_type: 'text',
    content_text: text,
    created_at: `2026-11-30T10:00:0${id.length}Z`,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.order = [];
  mocks.notSalesChat.mockResolvedValue(null);
  mocks.translateText.mockImplementation(
    async ({ text }: { text: string }) => ({
      text: `EN(${text.length})`,
      model: 'gpt-small',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    })
  );
  mocks.assertAiTransfer.mockImplementation(async () => {
    mocks.order.push('transfer');
  });
  mocks.reserveAiSpend.mockImplementation(async () => {
    mocks.order.push('reserve');
    return {
      allowed: true,
      reservation: { accountId: 'acct', day: 'd', micros: 1 },
    };
  });
  mocks.scoreWithSidecar.mockImplementation(async () => {
    mocks.order.push('sidecar');
    return {
      ok: true,
      result: {
        turns: [{ turn: 1, speaker: 'customer', probability: 0.4 }],
        finalProbability: 0.4,
        model: 'deepmost-0.5.2',
      },
    };
  });
});

describe('openAiKeyOf', () => {
  it('takes the chat key for OpenAI, else the embeddings key', () => {
    expect(
      openAiKeyOf({ provider: 'openai', apiKey: 'a', embeddingsApiKey: 'b' })
    ).toBe('a');
    expect(
      openAiKeyOf({ provider: 'anthropic', apiKey: 'a', embeddingsApiKey: 'b' })
    ).toBe('b');
    expect(
      openAiKeyOf({
        provider: 'anthropic',
        apiKey: 'a',
        embeddingsApiKey: null,
      })
    ).toBeNull();
  });
});

describe('openAiKeyOf with an OpenRouter embeddings key', () => {
  it('never returns an OpenRouter key', () => {
    const cfg = {
      provider: 'deepseek' as const,
      apiKey: 'a',
      embeddingsApiKey: 'b',
    };
    expect(
      openAiKeyOf({ ...cfg, embeddingsProvider: 'openrouter' })
    ).toBeNull();
    expect(openAiKeyOf({ ...cfg, embeddingsProvider: 'openai' })).toBe('b');
    expect(openAiKeyOf(cfg)).toBe('b');
    expect(
      openAiKeyOf({
        ...cfg,
        provider: 'openai',
        embeddingsProvider: 'openrouter',
      })
    ).toBe('a');
  });

  it('refuses an OpenRouter-shaped key even when the column says openai', () => {
    expect(
      openAiKeyOf({
        provider: 'deepseek',
        apiKey: 'a',
        embeddingsApiKey: 'sk-or-v1-abc',
        embeddingsProvider: 'openai',
      })
    ).toBeNull();
  });
});

describe('hasOpenAiKey', () => {
  /** One answer per select call, in order; records the column lists. */
  function adminReturning(...answers: Result[]) {
    const selects: string[] = [];
    mocks.adminClient.mockReturnValue({
      from: () => ({
        select: (columns: string) => {
          selects.push(columns);
          const answer = answers.shift() as Result;
          const q = {
            eq: () => q,
            maybeSingle: async () => answer,
          };
          return q;
        },
      }),
    });
    return selects;
  }
  const row = (over: Record<string, unknown>) => ({
    provider: 'deepseek',
    is_active: true,
    api_key: 'k',
    embeddings_api_key: 'e',
    ...over,
  });

  it('does not count an OpenRouter embeddings key', async () => {
    adminReturning({
      data: row({ embeddings_provider: 'openrouter' }),
      error: null,
    });
    expect(await hasOpenAiKey('acc')).toBe(false);
  });

  it('counts an OpenAI embeddings key', async () => {
    adminReturning({
      data: row({ embeddings_provider: 'openai' }),
      error: null,
    });
    expect(await hasOpenAiKey('acc')).toBe(true);
  });

  it('falls back before 395 and treats the key as OpenAI', async () => {
    const selects = adminReturning(
      {
        data: null,
        error: {
          code: '42703',
          message: 'column ai_configs.embeddings_provider does not exist',
        },
      },
      { data: row({}), error: null }
    );
    expect(await hasOpenAiKey('acc')).toBe(true);
    expect(selects).toHaveLength(2);
    expect(selects[0]).toContain('embeddings_provider');
    expect(selects[1]).not.toContain('embeddings_provider');
  });
});

describe('englishFor', () => {
  it('reuses a matching cached translation and translates the rest', async () => {
    const ar1 = 'أريد بطاقة ائتمان';
    const ar2 = 'متى يتم الرد من البنك';
    const admin = fakeDb({
      message_translations: {
        data: [
          {
            message_id: 'a',
            source_hash: sha(ar1),
            translated_text: 'I want a credit card',
          },
          { message_id: 'b', source_hash: 'stale', translated_text: 'old' },
        ],
        error: null,
      },
    });
    const { english, untranslated } = await englishFor(
      admin as never,
      CONFIG,
      'acct',
      'conv',
      [m('a', ar1), m('b', ar2), m('c', 'English only')]
    );
    expect(english.get('a')).toBe('I want a credit card');
    expect(english.get('b')).toBe(`EN(${ar2.length})`);
    expect(english.has('c')).toBe(false);
    expect(untranslated).toBe(0);
    expect(mocks.translateText).toHaveBeenCalledTimes(1);
    expect(mocks.translateText.mock.calls[0]![0]).toMatchObject({
      target: 'en',
      text: ar2,
    });
    const upsert = admin.calls.find((c) => c.method === 'upsert')!;
    expect(upsert.args[0]).toMatchObject({
      message_id: 'b',
      lang: 'en',
      source_hash: sha(ar2),
    });
    expect(mocks.logAiUsage.mock.calls[0]![1]).toMatchObject({
      mode: 'translate',
    });
  });

  it('translates at most 30 afresh and counts the rest', async () => {
    const admin = fakeDb({ message_translations: { data: [], error: null } });
    const many = Array.from({ length: 35 }, (_, i) =>
      m(`id${i}`, 'مرحبا أريد قرضا')
    );
    const { english, untranslated } = await englishFor(
      admin as never,
      CONFIG,
      'acct',
      'conv',
      many
    );
    expect(english.size).toBe(30);
    expect(untranslated).toBe(5);
  });

  it('stops starting translations at the budget', async () => {
    const admin = fakeDb({ message_translations: { data: [], error: null } });
    const turns = Array.from({ length: 8 }, (_, i) =>
      m(`x${i}`, 'أريد قرضا لشركتي')
    );
    // A budget below the minimum per call: nothing is started at all.
    const r = await englishFor(
      admin as never,
      CONFIG,
      'acct',
      'conv',
      turns,
      100
    );
    expect(mocks.translateText).not.toHaveBeenCalled();
    expect(r.untranslated).toBe(8);
  });

  it('ends at the budget and ignores a translation that finishes late', async () => {
    const admin = fakeDb({ message_translations: { data: [], error: null } });
    mocks.translateText.mockImplementation(
      ({ timeoutMs }: { timeoutMs: number }) =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ text: 'late', model: 'm', usage: null }),
            timeoutMs + 200
          )
        )
    );
    const started = Date.now();
    const r = await englishFor(
      admin as never,
      CONFIG,
      'acct',
      'conv',
      [m('a', 'أريد قرضا لشركتي')],
      2_100
    );
    const took = Date.now() - started;
    expect(took).toBeLessThan(2_250);
    expect(mocks.translateText.mock.calls[0]![0].timeoutMs).toBeLessThanOrEqual(
      2_100
    );
    expect(r.english.size).toBe(0);
    expect(r.untranslated).toBe(1);
  });

  it('a failed translation leaves the turn untranslated, a refused transfer stops the check', async () => {
    const admin = fakeDb({ message_translations: { data: [], error: null } });
    mocks.translateText.mockRejectedValueOnce(
      new AiError('x', { code: 'truncated', status: 502 })
    );
    const r = await englishFor(admin as never, CONFIG, 'acct', 'conv', [
      m('a', 'أريد قرضا لشركتي'),
    ]);
    expect(r.untranslated).toBe(1);
    mocks.translateText.mockRejectedValueOnce(
      new AiError('x', { code: 'transfer_basis_required', status: 451 })
    );
    await expect(
      englishFor(admin as never, CONFIG, 'acct', 'conv', [
        m('a', 'أريد قرضا لشركتي'),
      ])
    ).rejects.toMatchObject({ code: 'transfer_basis_required' });
  });
});

describe('runConversionCheck', () => {
  const conversation = {
    id: 'conv',
    account_id: 'acct',
    contact_id: 'contact',
    chat_sub_tag_id: 'sub',
  };
  const ROW = {
    id: 'score-1',
    created_at: '2026-12-01T00:00:00Z',
    requested_by: 'user-1',
    model_p: 0.4,
    taamul_p: 55,
    band: 'medium',
    turns: [{ turn: 1, speaker: 'customer', probability: 0.4 }],
    factors: [],
    model_version: 'deepmost-0.5.2',
  };

  function dbs({ cases = [] as unknown[], visible = ROW as unknown } = {}) {
    // The caller's client: the chat's messages, the stored row read back.
    const db = fakeDb({
      messages: {
        data: [m('a', 'I need a loan, my card is 4111 1111 1111 1111')],
        error: null,
      },
      conversation_conversion_scores: { data: visible, error: null },
      profiles: {
        data: [{ user_id: 'user-1', full_name: 'Agent One' }],
        error: null,
      },
    });
    // The service role: the signals (one rule for everyone) and the insert.
    const admin = fakeDb({
      contacts: {
        data: { opted_out_at: null, do_not_contact_at: null },
        error: null,
      },
      customer_documents: { data: null, error: null, count: 2 },
      cases: { data: cases, error: null },
      message_translations: { data: [], error: null },
      conversation_conversion_scores: { data: { id: 'score-1' }, error: null },
    });
    return { db, admin };
  }

  const run = (db: unknown, admin: unknown) =>
    runConversionCheck({
      db: db as never,
      admin: admin as never,
      config: CONFIG,
      openAiApiKey: 'sk-chat',
      accountId: 'acct',
      userId: 'user-1',
      conversation,
      now: new Date('2026-11-30T12:00:00Z'),
    });

  it('reads the signals by one rule, asks the register before the sidecar, and stores the blend', async () => {
    const { db, admin } = dbs();
    const { score, hidden } = await run(db, admin);
    expect(mocks.order).toEqual(['transfer', 'reserve', 'sidecar']);
    expect(mocks.assertAiTransfer.mock.calls[0]![1]).toBe(CONVERSION_PURPOSE);
    // The chat and the read-back go through the caller's client...
    expect(new Set(db.calls.map((c) => c.table))).toEqual(
      new Set(['messages', 'conversation_conversion_scores', 'profiles'])
    );
    // ...the signals through the service role, scoped to the workspace,
    // documents only from this chat.
    const docEqs = admin.calls
      .filter((c) => c.table === 'customer_documents' && c.method === 'eq')
      .map((c) => c.args);
    expect(docEqs).toEqual([
      ['account_id', 'acct'],
      ['conversation_id', 'conv'],
      ['source', 'chat'],
    ]);
    expect(
      admin.calls.some(
        (c) =>
          c.table === 'cases' && c.method === 'eq' && c.args[0] === 'account_id'
      )
    ).toBe(true);
    // The card number never left.
    const sent = mocks.scoreWithSidecar.mock.calls[0]![0];
    expect(JSON.stringify(sent.conversation)).not.toContain('4111');
    expect(sent.openAiApiKey).toBe('sk-chat');
    const insert = admin.calls.find((c) => c.method === 'insert')!
      .args[0] as Record<string, unknown>;
    // 40 + 10 (documents) + 5 (bank chosen).
    expect(insert).toMatchObject({
      account_id: 'acct',
      conversation_id: 'conv',
      requested_by: 'user-1',
      model_p: 0.4,
      taamul_p: 55,
      band: 'medium',
      model_version: 'deepmost-0.5.2',
      case_ids: [],
    });
    expect(JSON.stringify(insert)).not.toContain('loan');
    expect(hidden).toBe(false);
    expect(score!.requestedBy).toEqual({ id: 'user-1', name: 'Agent One' });
  });

  it('stores the case a floor or cap came from, and hides the result when the caller cannot read it', async () => {
    const { db, admin } = dbs({
      cases: [
        { id: 'k-lead', stage: 'Interested', outcome: null, closed_at: null },
        {
          id: 'k-dec',
          stage: 'Declined',
          outcome: 'Declined',
          closed_at: '2026-12-01T00:00:00Z',
        },
      ],
      visible: null,
    });
    const r = await run(db, admin);
    const insert = admin.calls.find((c) => c.method === 'insert')!
      .args[0] as Record<string, unknown>;
    // The lead outranks the declined case: no cap, no case stored.
    expect(insert.case_ids).toEqual([]);
    expect(r).toEqual({ score: null, hidden: true });

    const two = dbs({
      cases: [
        { id: 'k-sub', stage: 'Under review', outcome: null, closed_at: null },
      ],
    });
    await run(two.db, two.admin);
    const ins2 = two.admin.calls.find((c) => c.method === 'insert')!
      .args[0] as Record<string, unknown>;
    expect(ins2.case_ids).toEqual(['k-sub']);
    expect(ins2.taamul_p).toBe(55);
    expect(ins2.factors).toContainEqual(
      expect.objectContaining({ code: 'case_submitted', kind: 'floor' })
    );
  });

  it('refunds the spend when the sidecar refused before spending', async () => {
    const { db, admin } = dbs();
    mocks.scoreWithSidecar.mockResolvedValue({
      ok: false,
      code: 'busy',
      mayHaveSpent: false,
    });
    await expect(
      runConversionCheck({
        db: db as never,
        admin: admin as never,
        config: CONFIG,
        openAiApiKey: 'k',
        accountId: 'acct',
        userId: 'user-1',
        conversation,
      })
    ).rejects.toEqual(new ConversionError('conversion_busy', 503));
    expect(mocks.refundAiSpend).toHaveBeenCalledTimes(1);
    mocks.scoreWithSidecar.mockResolvedValue({
      ok: false,
      code: 'timeout',
      mayHaveSpent: true,
    });
    await expect(
      runConversionCheck({
        db: db as never,
        admin: admin as never,
        config: CONFIG,
        openAiApiKey: 'k',
        accountId: 'acct',
        userId: 'user-1',
        conversation,
      })
    ).rejects.toMatchObject({ code: 'conversion_timeout', status: 504 });
    expect(mocks.refundAiSpend).toHaveBeenCalledTimes(1);
  });

  it('stops at the spend cap and at a refused transfer, before the sidecar', async () => {
    const { db, admin } = dbs();
    mocks.reserveAiSpend.mockResolvedValue({
      allowed: false,
      reservation: null,
    });
    await expect(
      runConversionCheck({
        db: db as never,
        admin: admin as never,
        config: CONFIG,
        openAiApiKey: 'k',
        accountId: 'acct',
        userId: 'u',
        conversation,
      })
    ).rejects.toMatchObject({ code: 'ai_spend_cap', status: 429 });
    mocks.assertAiTransfer.mockRejectedValue(
      new AiError('x', { code: 'transfer_basis_required', status: 451 })
    );
    await expect(
      runConversionCheck({
        db: db as never,
        admin: admin as never,
        config: CONFIG,
        openAiApiKey: 'k',
        accountId: 'acct',
        userId: 'u',
        conversation,
      })
    ).rejects.toMatchObject({ code: 'transfer_basis_required' });
    expect(mocks.scoreWithSidecar).not.toHaveBeenCalled();
  });

  describe('HR lines', () => {
    const withChannels = (channels: (string | null)[]) => {
      const { admin } = dbs();
      const db = fakeDb({
        messages: {
          data: channels.map((c, i) => ({
            ...m('a'.repeat(i + 1), `hello ${i}`),
            channel_id: c,
          })),
          error: null,
        },
        conversation_conversion_scores: { data: ROW, error: null },
        profiles: { data: [], error: null },
      });
      return { db, admin };
    };

    it('refuses a chat that came in on an HR line before anything is spent', async () => {
      mocks.notSalesChat.mockImplementation(
        async (_db: unknown, a: { inboundChannelId: string }) =>
          a.inboundChannelId === 'hr-line'
            ? 'The message came in on an HR line.'
            : null
      );
      const { db, admin } = withChannels(['sales-line', 'hr-line', 'hr-line']);
      await expect(run(db, admin)).rejects.toEqual(
        new ConversionError('not_sales_chat', 409)
      );
      expect(mocks.notSalesChat).toHaveBeenCalledWith(admin, {
        conversationId: 'conv',
        inboxDepartment: null,
        inboundChannelId: 'hr-line',
        readOnly: true,
      });
      expect(mocks.translateText).not.toHaveBeenCalled();
      expect(mocks.assertAiTransfer).not.toHaveBeenCalled();
      expect(mocks.reserveAiSpend).not.toHaveBeenCalled();
      expect(mocks.scoreWithSidecar).not.toHaveBeenCalled();
      expect(admin.calls.filter((c) => c.method === 'insert')).toEqual([]);
    });

    it('still runs when no channel is an HR line, asking once per distinct channel', async () => {
      const { db, admin } = withChannels(['a-line', 'a-line', 'b-line']);
      await run(db, admin);
      expect(
        mocks.notSalesChat.mock.calls.map((c) => c[1].inboundChannelId)
      ).toEqual(['a-line', 'b-line']);
      expect(mocks.scoreWithSidecar).toHaveBeenCalledTimes(1);
      expect(
        JSON.stringify(mocks.scoreWithSidecar.mock.calls[0])
      ).not.toContain('a-line');
    });

    it('asks nothing for messages without a channel', async () => {
      const { db, admin } = withChannels([null, null]);
      await run(db, admin);
      expect(mocks.notSalesChat).not.toHaveBeenCalled();
      expect(mocks.scoreWithSidecar).toHaveBeenCalledTimes(1);
    });

    it('fails closed when the check cannot be read', async () => {
      mocks.notSalesChat.mockRejectedValue(new Error('HR line lookup: down'));
      const { db, admin } = withChannels(['a-line']);
      await expect(run(db, admin)).rejects.toThrow('HR line lookup');
      expect(mocks.scoreWithSidecar).not.toHaveBeenCalled();
      expect(mocks.reserveAiSpend).not.toHaveBeenCalled();
    });
  });

  it('refuses a chat with nothing to score', async () => {
    const db = fakeDb({ messages: { data: [], error: null } });
    await expect(
      runConversionCheck({
        db: db as never,
        admin: fakeDb({}) as never,
        config: CONFIG,
        openAiApiKey: 'k',
        accountId: 'acct',
        userId: 'u',
        conversation,
      })
    ).rejects.toEqual(new ConversionError('no_messages', 422));
  });
});
