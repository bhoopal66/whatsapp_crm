import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AiError } from '@/lib/ai/types';
import type { AiConfig } from '@/lib/ai/types';

const mocks = vi.hoisted(() => ({
  generateReply: vi.fn(),
  logAiUsage: vi.fn(),
  logFailedAiUsage: vi.fn(),
}));
vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: () => 'admin' }));
vi.mock('@/lib/ai/generate', () => ({ generateReply: mocks.generateReply }));
vi.mock('@/lib/ai/usage', () => ({
  logAiUsage: mocks.logAiUsage,
  logFailedAiUsage: mocks.logFailedAiUsage,
}));

import { ANALYSIS_MAX_TOKENS, runAnalysisModel } from './run-model';

const config = { provider: 'deepseek', model: 'm' } as AiConfig;
const usage = { promptTokens: 1, completionTokens: 2, totalTokens: 3 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.generateReply.mockResolvedValue({ text: '{}', usage });
  mocks.logAiUsage.mockResolvedValue(undefined);
  mocks.logFailedAiUsage.mockResolvedValue(undefined);
});

describe('runAnalysisModel', () => {
  it("is the Assistant's call when a person asked, with room for a whole report", async () => {
    await runAnalysisModel(config, 's', [], 'acc');
    const args = mocks.generateReply.mock.calls[0][0];
    expect(args.purpose).toBe('chat_assist');
    expect(args.maxTokens).toBe(ANALYSIS_MAX_TOKENS);
    // Under the route's 60 s.
    expect(args.timeoutMs).toBe(55_000);
    expect(mocks.logAiUsage.mock.calls[0][1]).toMatchObject({
      accountId: 'acc',
      mode: 'chat_assist',
      usage,
    });
  });

  it('is registered and counted as a call review for the automatic ones', async () => {
    await runAnalysisModel(config, 's', [], 'acc', {
      use: 'call_review',
      timeoutMs: 120_000,
    });
    const args = mocks.generateReply.mock.calls[0][0];
    expect(args.purpose).toBe('call_review');
    expect(args.timeoutMs).toBe(120_000);
    expect(mocks.logAiUsage.mock.calls[0][1].mode).toBe('call_review');
  });

  it('counts a failed call under the same use', async () => {
    const err = new AiError('cut off', { code: 'truncated', usage });
    mocks.generateReply.mockRejectedValue(err);
    await expect(
      runAnalysisModel(config, 's', [], 'acc', { use: 'call_review' })
    ).rejects.toBe(err);
    expect(mocks.logFailedAiUsage.mock.calls[0][2].mode).toBe('call_review');
    expect(mocks.logAiUsage).not.toHaveBeenCalled();
  });
});
