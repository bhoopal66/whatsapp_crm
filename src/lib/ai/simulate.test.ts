import { beforeEach, describe, expect, it, vi } from 'vitest';

// simulateBotReply: the playground's reply pipeline, shared with the
// brain chat tests. The gates run for real; retrieval and the model are
// mocked at the module boundary.

const mocks = vi.hoisted(() => ({
  retrieveKnowledgeScored: vi.fn(),
  generateReply: vi.fn(),
}));

vi.mock('./knowledge', () => ({
  retrieveKnowledgeScored: mocks.retrieveKnowledgeScored,
}));
vi.mock('./generate', () => ({ generateReply: mocks.generateReply }));

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  knowledgeSearchFailing,
  simulateBotReply,
  type SimulateArgs,
} from './simulate';
import { AiError, type AiConfig } from './types';

const db = {} as SupabaseClient;

function config(over: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-m',
    systemPrompt: 'You sell business accounts.',
    escalationKeywords: ['lawyer'],
    retrievalMinScore: 0.5,
    strictGrounding: true,
    handoffMessage: 'A colleague will take over.',
    ...over,
  } as AiConfig;
}

function args(over: Partial<SimulateArgs> = {}): SimulateArgs {
  return {
    db,
    accountId: 'account-1',
    config: config(),
    messages: [
      { role: 'user', content: 'What are the fees for a business account?' },
    ],
    purpose: 'brain_test',
    ...over,
  };
}

describe('simulateBotReply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.retrieveKnowledgeScored.mockResolvedValue({
      excerpts: ['Account opening fee: AED 1,500.'],
      passages: [],
      bestSimilarity: 0.8,
      hasKnowledgeBase: true,
    });
    mocks.generateReply.mockResolvedValue({
      text: 'The fee is AED 1,500.',
      handoff: false,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
  });

  it('sends the escalation message on a keyword when one is set (396)', async () => {
    const result = await simulateBotReply(
      args({
        config: config({ escalationMessage: 'Sorry to hear that.' }),
        messages: [{ role: 'user', content: 'I will call my lawyer' }],
      })
    );
    expect(result).toMatchObject({
      kind: 'gate',
      reply: 'Sorry to hear that.',
      handoffReason: 'keyword',
    });
  });

  it('hands over on an escalation keyword before retrieval or the model', async () => {
    const result = await simulateBotReply(
      args({
        messages: [{ role: 'user', content: 'I will call my lawyer' }],
      })
    );
    expect(result).toEqual({
      kind: 'gate',
      reply: 'A colleague will take over.',
      handoff: true,
      handoffReason: 'keyword',
      detail: 'lawyer',
    });
    expect(mocks.retrieveKnowledgeScored).not.toHaveBeenCalled();
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('hands over when retrieval falls below the threshold, with an empty reply when no handoff message is set', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue({
      excerpts: ['Something unrelated.'],
      passages: [],
      bestSimilarity: 0.2,
      hasKnowledgeBase: true,
    });
    const result = await simulateBotReply(
      args({ config: config({ handoffMessage: null }) })
    );
    expect(result).toEqual({
      kind: 'gate',
      reply: '',
      handoff: true,
      handoffReason: 'no_knowledge',
      detail: 'best similarity 0.20 < 0.50',
    });
    expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledWith(
      db,
      'account-1',
      expect.objectContaining({ model: 'gpt-m' }),
      'What are the fees for a business account?'
    );
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('answers through the model with the auto-reply prompt, the excerpts, the notes and the given purpose', async () => {
    const messages = args().messages;
    const result = await simulateBotReply(
      args({ notes: ['Answer in Arabic.'] })
    );
    expect(result).toEqual({
      kind: 'model',
      reply: 'The fee is AED 1,500.',
      handoff: false,
      handoffReason: null,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      excerpts: 1,
    });
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    const call = mocks.generateReply.mock.calls[0][0];
    expect(call.purpose).toBe('brain_test');
    expect(call.messages).toEqual(messages);
    expect(call.model).toBeUndefined();
    expect(call.systemPrompt).toContain('Account opening fee: AED 1,500.');
    expect(call.systemPrompt).toContain('Answer in Arabic.');
    expect(call.systemPrompt).toContain('You sell business accounts.');
  });

  it("puts a real chat's campaign in the prompt, as live does", async () => {
    await simulateBotReply(
      args({ campaign: { name: 'Spring offer', body: 'Zero fees in May.' } })
    );
    const call = mocks.generateReply.mock.calls[0][0];
    expect(call.systemPrompt).toContain('"Spring offer"');
    expect(call.systemPrompt).toContain('Zero fees in May.');
  });

  it('reports a model hand-over', async () => {
    mocks.generateReply.mockResolvedValue({
      text: 'Let me get a colleague.',
      handoff: true,
      usage: null,
    });
    const result = await simulateBotReply(args());
    expect(result).toMatchObject({
      kind: 'model',
      reply: 'Let me get a colleague.',
      handoff: true,
      handoffReason: 'model',
      usage: null,
    });
  });

  it('shows the handoff message for a model hand-over with no closing line', async () => {
    mocks.generateReply.mockResolvedValue({
      text: '',
      handoff: true,
      usage: null,
    });
    expect(await simulateBotReply(args())).toMatchObject({
      kind: 'model',
      reply: 'A colleague will take over.',
      handoff: true,
      handoffReason: 'model',
    });
    expect(
      await simulateBotReply(args({ config: config({ handoffMessage: null }) }))
    ).toMatchObject({ kind: 'model', reply: '', handoff: true });
  });

  it('lets a model error propagate', async () => {
    const err = new AiError('rate limited', {
      code: 'rate_limited',
      status: 429,
    });
    mocks.generateReply.mockRejectedValue(err);
    await expect(simulateBotReply(args())).rejects.toBe(err);
  });
});

// ---------------------------------------------------------------------
// Fidelity with the live auto-reply (auto-reply.ts): the same helpers make
// the same decisions. Routing is left to the heuristic (no decision
// layer), as live does when Jev is unavailable.

const live = vi.hoisted(() => ({
  enforcedPartnerBanks: vi.fn(async (): Promise<string[] | null> => null),
}));

vi.mock('./typesafe-gates', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./typesafe-gates')>()),
  enforcedPartnerBanks: live.enforcedPartnerBanks,
}));
vi.mock('@/lib/typesafe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/typesafe')>()),
  getDecisionLayer: () => null,
}));

function routedConfig(over: Partial<AiConfig> = {}): AiConfig {
  return config({
    provider: 'deepseek',
    model: 'deepseek-chat',
    modelSmall: 'deepseek-small',
    modelLarge: 'deepseek-v4-pro',
    modelRouting: true,
    ...over,
  });
}

const HARD = 'What are the fees? And how long does the account take to open?';
const USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };

describe('simulateBotReply mirrors the live auto-reply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    live.enforcedPartnerBanks.mockResolvedValue(null);
    mocks.retrieveKnowledgeScored.mockResolvedValue({
      excerpts: ['Account opening fee: AED 1,500.'],
      passages: [],
      bestSimilarity: 0.8,
      hasKnowledgeBase: true,
    });
    mocks.generateReply.mockResolvedValue({
      text: 'The fee is AED 1,500.',
      handoff: false,
      usage: USAGE,
    });
  });

  it('sends the sensitive-data warning instead of any answer (081)', async () => {
    const result = await simulateBotReply(
      args({
        config: config({
          sensitiveDataReply: 'Please do not share card numbers here.',
        }),
        messages: [
          { role: 'user', content: 'My card is 4111 1111 1111 1111, lawyer' },
        ],
      })
    );
    expect(result).toEqual({
      kind: 'sensitive',
      reply: 'Please do not share card numbers here.',
      handoff: false,
      handoffReason: null,
    });
    expect(mocks.retrieveKnowledgeScored).not.toHaveBeenCalled();
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('answers a hard message on the routed large model (DeepSeek v4 pro)', async () => {
    const result = await simulateBotReply(
      args({
        config: routedConfig(),
        messages: [{ role: 'user', content: HARD }],
      })
    );
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    expect(mocks.generateReply.mock.calls[0][0].model).toBe('deepseek-v4-pro');
    expect(result).toMatchObject({
      kind: 'model',
      reply: 'The fee is AED 1,500.',
      routing: {
        tier: 'large',
        model: 'deepseek-v4-pro',
        source: 'heuristic',
        escalated: false,
        generations: [{ model: 'deepseek-v4-pro', usage: USAGE }],
      },
    });
  });

  it('answers a first greeting on the small model without retrieval', async () => {
    const result = await simulateBotReply(
      args({
        config: routedConfig(),
        messages: [{ role: 'user', content: 'Hi' }],
      })
    );
    expect(mocks.retrieveKnowledgeScored).not.toHaveBeenCalled();
    expect(mocks.generateReply.mock.calls[0][0].model).toBe('deepseek-small');
    expect(result).toMatchObject({
      kind: 'model',
      excerpts: 0,
      routing: { tier: 'small', model: 'deepseek-small' },
    });
  });

  it('hands off as error when the knowledge search failed under a floor or strict grounding', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue({
      excerpts: ['Account opening fee: AED 1,500.'],
      passages: [],
      bestSimilarity: null,
      hasKnowledgeBase: true,
      failed: true,
    });
    expect(await simulateBotReply(args())).toEqual({
      kind: 'gate',
      reply: 'A colleague will take over.',
      handoff: true,
      handoffReason: 'error',
      detail: 'Knowledge base search failed',
    });
    expect(mocks.generateReply).not.toHaveBeenCalled();

    // Neither setting: the full-text hit is answered, as live does.
    const open = await simulateBotReply(
      args({
        config: config({ retrievalMinScore: null, strictGrounding: false }),
      })
    );
    expect(open).toMatchObject({ kind: 'model', handoff: false });
  });

  describe('an opt-out word (STOP, unsubscribe)', () => {
    const LINE = "Understood. You won't receive any more messages from us.";
    const stop = (over: Partial<SimulateArgs> = {}) =>
      args({ messages: [{ role: 'user', content: 'STOP' }], ...over });

    it("is the model's closing line and a hand-over, though the model left the marker off", async () => {
      mocks.generateReply.mockResolvedValue({
        text: LINE,
        handoff: false,
        usage: USAGE,
      });
      expect(await simulateBotReply(stop())).toEqual({
        kind: 'model',
        reply: LINE,
        handoff: true,
        handoffReason: 'keyword',
        usage: USAGE,
        excerpts: 0,
      });
      expect(mocks.generateReply).toHaveBeenCalledTimes(1);
    });

    it('says nothing when an escalation keyword stops the turn first, as live', async () => {
      const result = await simulateBotReply(
        args({
          config: config({
            escalationKeywords: ['refund'],
            escalationMessage: 'We are sorry. A manager will call you.',
            handoffMessage: 'A colleague will be in touch shortly.',
          }),
          messages: [{ role: 'user', content: 'I want a refund\nSTOP' }],
        })
      );
      expect(result).toEqual({
        kind: 'gate',
        reply: '',
        handoff: true,
        handoffReason: 'keyword',
        detail: 'refund',
      });
      expect(mocks.generateReply).not.toHaveBeenCalled();
    });

    it('wins over the sensitive-data warning: a silent hand-over, no model', async () => {
      const result = await simulateBotReply(
        args({
          config: config({
            sensitiveDataReply: 'Please do not share ID or card numbers here.',
          }),
          messages: [
            { role: 'user', content: 'card 4111 1111 1111 1111\nSTOP' },
          ],
        })
      );
      expect(result).toEqual({
        kind: 'gate',
        reply: '',
        handoff: true,
        handoffReason: 'keyword',
        detail: 'STOP',
      });
      expect(mocks.generateReply).not.toHaveBeenCalled();
    });

    it('retrieves nothing, so a failed knowledge search cannot stand in for the closing line', async () => {
      mocks.retrieveKnowledgeScored.mockResolvedValue({
        excerpts: [],
        passages: [],
        bestSimilarity: null,
        hasKnowledgeBase: true,
        failed: true,
      });
      mocks.generateReply.mockResolvedValue({
        text: LINE,
        handoff: true,
        usage: USAGE,
      });
      // A burst: a question long enough for the knowledge gate, then STOP.
      const burst = 'What are the fees for a business account?';
      const result = await simulateBotReply(
        stop({ messages: [{ role: 'user', content: `${burst}\nSTOP` }] })
      );
      expect(mocks.retrieveKnowledgeScored).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        kind: 'model',
        reply: LINE,
        handoff: true,
        handoffReason: 'keyword',
      });
      // The same search fails the question alone under strict grounding.
      expect(
        await simulateBotReply(
          args({ messages: [{ role: 'user', content: burst }] })
        )
      ).toMatchObject({ kind: 'gate', handoffReason: 'error' });
    });

    it('is silent, never the handoff message, when the model wrote no closing line', async () => {
      mocks.generateReply.mockResolvedValue({
        text: '',
        handoff: true,
        usage: USAGE,
      });
      expect(await simulateBotReply(stop())).toMatchObject({
        kind: 'model',
        reply: '',
        handoff: true,
        handoffReason: 'keyword',
      });
    });

    it("retries a failed routed model on the account's model, still with nothing retrieved", async () => {
      mocks.generateReply
        .mockRejectedValueOnce(
          new AiError('model not found', {
            code: 'provider_error',
            status: 502,
          })
        )
        .mockResolvedValueOnce({ text: LINE, handoff: false, usage: USAGE });
      // Two questions route to the large model; STOP closes the burst.
      const result = await simulateBotReply(
        stop({
          config: routedConfig(),
          messages: [{ role: 'user', content: `${HARD}\nSTOP` }],
        })
      );
      expect(mocks.generateReply).toHaveBeenCalledTimes(2);
      expect(mocks.generateReply.mock.calls[0][0].model).toBe(
        'deepseek-v4-pro'
      );
      expect(mocks.generateReply.mock.calls[1][0].model).toBeUndefined();
      expect(mocks.retrieveKnowledgeScored).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        reply: LINE,
        handoff: true,
        handoffReason: 'keyword',
        routing: { tier: 'large', escalated: true },
      });
    });

    it('reads a sentence with the word in it as any other message', async () => {
      const result = await simulateBotReply(
        args({
          messages: [
            { role: 'user', content: 'Please stop sending me the same form' },
          ],
        })
      );
      expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        kind: 'model',
        handoff: false,
        handoffReason: null,
      });
    });
  });

  it("puts the account's partner banks line in the prompt where the guardrail enforces it", async () => {
    live.enforcedPartnerBanks.mockResolvedValue(['FAB', 'ADCB']);
    await simulateBotReply(args());
    expect(live.enforcedPartnerBanks).toHaveBeenCalledWith('account-1');
    expect(mocks.generateReply.mock.calls[0][0].systemPrompt).toContain(
      'The business works with these partner banks: FAB, ADCB. Only discuss these banks.'
    );
  });

  it("retries once on the account's model when the routed tier's model fails", async () => {
    const err = new AiError('model not found', {
      code: 'provider_error',
      status: 502,
    });
    mocks.generateReply.mockRejectedValueOnce(err);
    const result = await simulateBotReply(
      args({
        config: routedConfig(),
        messages: [{ role: 'user', content: HARD }],
      })
    );
    expect(mocks.generateReply).toHaveBeenCalledTimes(2);
    expect(mocks.generateReply.mock.calls[0][0].model).toBe('deepseek-v4-pro');
    // Undefined: the account's own model.
    expect(mocks.generateReply.mock.calls[1][0].model).toBeUndefined();
    expect(result).toMatchObject({
      kind: 'model',
      reply: 'The fee is AED 1,500.',
      routing: {
        tier: 'large',
        model: 'deepseek-chat',
        escalated: true,
        generations: [
          { model: 'deepseek-v4-pro', usage: null },
          { model: 'deepseek-chat', usage: USAGE },
        ],
      },
    });
  });

  it('does not retry a rate-limit failure, which holds for every model on the key', async () => {
    const err = new AiError('rate limited', {
      code: 'rate_limited',
      status: 429,
    });
    mocks.generateReply.mockRejectedValue(err);
    await expect(
      simulateBotReply(
        args({
          config: routedConfig(),
          messages: [{ role: 'user', content: HARD }],
        })
      )
    ).rejects.toBe(err);
    expect(mocks.generateReply).toHaveBeenCalledTimes(1);
  });

  it("escalates a small-tier hand-over to the account's model, grounded first", async () => {
    mocks.generateReply.mockResolvedValueOnce({
      text: '',
      handoff: true,
      usage: null,
    });
    const result = await simulateBotReply(
      args({
        config: routedConfig(),
        messages: [{ role: 'user', content: 'Hi' }],
      })
    );
    expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledTimes(1);
    expect(mocks.generateReply).toHaveBeenCalledTimes(2);
    expect(mocks.generateReply.mock.calls[1][0].systemPrompt).toContain(
      'Account opening fee: AED 1,500.'
    );
    expect(result).toMatchObject({
      kind: 'model',
      handoff: false,
      routing: { tier: 'small', model: 'deepseek-chat', escalated: true },
    });
  });
});

describe('knowledgeSearchFailing', () => {
  const FAILED = {
    excerpts: [],
    passages: [],
    bestSimilarity: null,
    hasKnowledgeBase: true,
    failed: true,
  };
  const FOUND = {
    excerpts: ['Account opening fee: AED 1,500.'],
    passages: [],
    bestSimilarity: 0.8,
    hasKnowledgeBase: true,
  };
  const probe = (over: Partial<AiConfig> = {}) =>
    knowledgeSearchFailing({
      db: {} as SupabaseClient,
      accountId: 'a1',
      config: config(over),
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is true when the search fails twice and the account answers only from knowledge', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue(FAILED);
    expect(await probe()).toBe(true);
    expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledTimes(2);
    // A plain question of its own: no customer text leaves for a probe.
    const question = mocks.retrieveKnowledgeScored.mock.calls[0][3] as string;
    expect(question.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    expect(mocks.generateReply).not.toHaveBeenCalled();
  });

  it('is false when one failure is followed by a search that works', async () => {
    mocks.retrieveKnowledgeScored
      .mockResolvedValueOnce(FAILED)
      .mockResolvedValueOnce(FOUND);
    expect(await probe()).toBe(false);
    expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledTimes(2);
  });

  it('asks once when the search works', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue(FOUND);
    expect(await probe()).toBe(false);
    expect(mocks.retrieveKnowledgeScored).toHaveBeenCalledTimes(1);
  });

  it('is false for a search that works and finds nothing close: that is an answer', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue({
      excerpts: [],
      passages: [],
      bestSimilarity: 0.1,
      hasKnowledgeBase: true,
    });
    expect(await probe()).toBe(false);
  });

  it('is false when a failed search hands nothing over: no strict grounding and no score floor', async () => {
    mocks.retrieveKnowledgeScored.mockResolvedValue(FAILED);
    expect(
      await probe({ strictGrounding: false, retrievalMinScore: null })
    ).toBe(false);
  });
});
