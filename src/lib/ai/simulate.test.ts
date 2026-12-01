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
import { simulateBotReply, type SimulateArgs } from './simulate';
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
